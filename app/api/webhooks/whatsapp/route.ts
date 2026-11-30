import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import {
  getWhatsAppConfig,
  verifyWhatsAppSignature,
  extractWhatsAppMessages,
  sendWhatsAppMessage
} from "@/lib/whatsapp";
import { processInboundWhatsAppMessage } from "@/lib/whatsapp-bot";
import { formatKenyanPhone } from "@/lib/money";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");

  const config = getWhatsAppConfig();

  if (mode === "subscribe" && token && token === config.verifyToken) {
    return new Response(challenge || "", { status: 200 });
  }

  return new Response("Forbidden: Invalid verification token", { status: 403 });
}

export async function POST(req: Request) {
  const rawBody = await req.text();
  const signature = req.headers.get("x-hub-signature-256");

  // 1. Signature verification
  if (process.env.WHATSAPP_APP_SECRET && !verifyWhatsAppSignature(rawBody, signature)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let payload: any = null;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const messages = extractWhatsAppMessages(payload);
  const db = getSupabaseAdmin();

  const processed: Array<{ messageId: string; senderPhone: string; handled: boolean; orderNumber?: string }> = [];

  if (messages.length > 0) {
    for (const msg of messages) {
      try {
        // Upsert contact
        if (db) {
          await db
            .from("whatsapp_contacts")
            .upsert(
              {
                phone: msg.senderPhone,
                contact_name: msg.senderName || null
              },
              { onConflict: "phone" }
            );

          // Store message idempotently (ignore duplicates based on external_message_id)
          await db.from("whatsapp_messages").upsert(
            {
              external_message_id: msg.messageId,
              sender_phone: msg.senderPhone,
              message_body: msg.text,
              message_type: msg.type,
              processing_status: "PROCESSED",
              received_at: msg.timestamp
            },
            {
              onConflict: "external_message_id",
              ignoreDuplicates: true
            }
          );
        }

        // 2. Run the ordering bot
        const botResult = await processInboundWhatsAppMessage(
          msg.senderPhone,
          msg.senderName || undefined,
          msg.text
        );

        processed.push({
          messageId: msg.messageId,
          senderPhone: msg.senderPhone,
          handled: botResult.handled,
          orderNumber: botResult.orderNumber
        });

        // 3. If the bot created an order, optionally send the confirmation via WhatsApp
        // (processInboundWhatsAppMessage already builds the reply text; send it now)
        if (botResult.handled && botResult.reply && db) {
          await sendWhatsAppMessageFromBot(msg.senderPhone, botResult.reply);
        }

        // Link message to order if created
        if (botResult.orderNumber && db) {
          const { data: order } = await db
            .from("orders")
            .select("id")
            .eq("order_number", botResult.orderNumber)
            .maybeSingle();
          if (order) {
            await db
              .from("whatsapp_messages")
              .update({ linked_order_id: order.id })
              .eq("external_message_id", msg.messageId);
          }
        }
      } catch (err) {
        console.error("[WhatsApp Bot Processing Error]", err);
        processed.push({
          messageId: msg.messageId,
          senderPhone: msg.senderPhone,
          handled: false
        });
      }
    }
  }

  return NextResponse.json({
    received: true,
    count: messages.length,
    processed
  });
}

// Helper to send the bot's reply text via WhatsApp
async function sendWhatsAppMessageFromBot(recipientPhone: string, text: string) {
  await sendWhatsAppMessage(formatKenyanPhone(recipientPhone), text);
}

