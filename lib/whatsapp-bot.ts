import { sendWhatsAppMessage, getWhatsAppConfig } from "./whatsapp";
import { formatKenyanPhone } from "./money";
import { getSupabaseAdmin } from "./supabase/server";
import { validateKenyanPhone } from "./validation";
import { kes, KES_DELIVERY_FEE } from "./money";
import { demoMenu } from "./demo-menu";
import type { MenuItem } from "./types";

/**
 * AYOTD WhatsApp Ordering Bot
 *
 * Collects order details from customers via WhatsApp free-text messages:
 *   - The order (what they want to eat)
 *   - Name
 *   - Phone number
 *   - Delivery address (if delivery)
 *
 * When all required fields are present, it creates an order in Supabase
 * (using the service role) and sends a confirmation with the order number
 * and a tracking link.
 */

export interface WhatsAppOrderFields {
  itemsHint: string;
  customerName?: string;
  phone?: string;
  address?: string;
  fulfilmentType: "DELIVERY" | "PICKUP";
  paymentMethod: "MPESA" | "CASH";
}

export interface WhatsAppBotResult {
  handled: boolean;
  reply?: string;
  orderNumber?: string;
  orderId?: string;
  missingFields?: string[];
}

// ---------------------------------------------------------------------------
// In-memory conversation state for multi-turn ordering
// ---------------------------------------------------------------------------

// Key: sender phone (254... format). Value: accumulated fields + step.
const conversationState = new Map<string, WhatsAppOrderFields & { step: number }>();

// Steps:
// 0 = waiting for order details (items)
// 1 = waiting for name
// 2 = waiting for phone
// 3 = waiting for address (delivery only)
// 4 = all collected -> create order

const BOT_NAME = "AYOTD";
const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

function normalizePhone(raw: string): string | null {
  const v = validateKenyanPhone(raw);
  return v.isValid ? v.normalized : null;
}

function extractName(text: string): string | null {
  const patterns = [
    /(?:my name is|name is|i am|i'm|call me|am)\s+([A-Za-z][A-Za-z\s]{1,40})/i,
    /(?:name):\s*([A-Za-z][A-Za-z\s]{1,40})/i
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) return m[1].trim().replace(/\s+/g, " ");
  }
  return null;
}

function extractPhone(text: string): string | null {
  // Find phone-like substrings and validate each
  const candidates = text.match(/(?:\+?254|0)?[17]\d{8}/g) || [];
  for (const c of candidates) {
    const norm = normalizePhone(c);
    if (norm) return norm;
  }
  return null;
}

function extractAddress(text: string): string | null {
  const patterns = [
    /(?:deliver to|delivery to|bring to|send to|address is|address:|located at|at)\s+([^,\n\.]{3,80})/i,
    /(?:hall|hostel|block|room|house|estate|est\.|near)\s+([^,\n\.]{3,60})/i
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) return m[0].trim();
  }
  return null;
}

function extractItems(text: string, menu: MenuItem[]): { itemsHint: string; matched: MenuItem[] } {
  const lower = text.toLowerCase();
  const matched: MenuItem[] = [];
  let hint = text;

  // Try to match menu item names (case-insensitive)
  for (const item of menu) {
    if (lower.includes(item.name.toLowerCase())) {
      matched.push(item);
    }
  }

  // Extract quantity hints like "2 plates of X", "3x chapati"
  const qtyMatches = text.match(/(\d+)\s*(?:x|plates of|pieces of|pcs of|of)\s+([^,\n\.]{2,40})/gi);
  if (qtyMatches) {
    hint = qtyMatches.join("; ");
  }

  return { itemsHint: hint, matched };
}

function detectFulfilment(text: string): "DELIVERY" | "PICKUP" {
  const lower = text.toLowerCase();
  const deliveryKeywords = ["deliver", "delivery", "hostel", "room", "hall", "block", "address", "doorstep"];
  if (deliveryKeywords.some((k) => lower.includes(k))) {
    return "DELIVERY";
  }
  return "PICKUP";
}

function detectPayment(text: string): "MPESA" | "CASH" {
  const lower = text.toLowerCase();
  if (lower.includes("m-pesa") || lower.includes("mpesa") || lower.includes("stk") || lower.includes("pin")) {
    return "MPESA";
  }
  return "CASH";
}

// ---------------------------------------------------------------------------
// Field extraction from a single free-text message
// ---------------------------------------------------------------------------

export function parseOrderFromWhatsAppText(
  text: string,
  menu: MenuItem[]
): WhatsAppOrderFields {
  const { itemsHint, matched } = extractItems(text, menu);

  return {
    itemsHint,
    customerName: extractName(text) || undefined,
    phone: extractPhone(text) ? normalizePhone(extractPhone(text)!)! : undefined,
    address: extractAddress(text) || undefined,
    fulfilmentType: detectFulfilment(text),
    paymentMethod: detectPayment(text)
  };
}

// ---------------------------------------------------------------------------
// Missing-field detection
// ---------------------------------------------------------------------------

export function missingFieldsForOrder(fields: WhatsAppOrderFields): string[] {
  const missing: string[] = [];
  if (!fields.itemsHint || fields.itemsHint.trim().length < 2) missing.push("items");
  if (!fields.customerName) missing.push("name");
  if (!fields.phone) missing.push("phone");
  if (fields.fulfilmentType === "DELIVERY" && !fields.address) missing.push("address");
  return missing;
}

// ---------------------------------------------------------------------------
// Reply message builders
// ---------------------------------------------------------------------------

function buildClarificationReply(fields: WhatsAppOrderFields, missing: string[]): string {
  const lines = [`*AYOTD Order Bot* 🍽️`, ""];
  lines.push("I received your message, but I need a few more details to place your order:");

  const fieldLabels: Record<string, string> = {
    items: "🍛 What would you like to order? (e.g. 2 plates of Chicken Pilau)",
    name: "👤 Your full name",
    phone: "📞 Your phone number (e.g. 0712345678)",
    address: "📍 Your delivery address (e.g. Hall 4, Room 218)"
  };

  for (const field of missing) {
    lines.push(`• ${fieldLabels[field]}`);
  }

  lines.push("");
  lines.push("Please reply with the missing details and I'll place your order right away.");
  lines.push("");
  lines.push("_Tip: You can send everything in one message: '2 Pilau, John Doe, 0712345678, deliver to Hall 4 Room 218'_");

  return lines.join("\n");
}

function buildConfirmationReply(orderNumber: string, totalAmount: number, fields: WhatsAppOrderFields): string {
  const trackUrl = `${APP_URL}/track?order=${encodeURIComponent(orderNumber)}`;
  const lines = [
    `*✅ Order Confirmed — AYOTD*`,
    "",
    `Order Number: *${orderNumber}*`,
    `Items: ${fields.itemsHint}`,
    `Name: ${fields.customerName || "—"}`,
    `Phone: ${fields.phone || "—"}`,
    `Fulfilment: ${fields.fulfilmentType === "DELIVERY" ? "Delivery" : "Collection"}`,
    fields.address ? `Address: ${fields.address}` : "",
    `Payment: ${fields.paymentMethod === "MPESA" ? "M-Pesa (STK Push)" : "Cash"}`,
    `Total: ${kes(totalAmount)}`,
    "",
    "Track your order in real-time:",
    trackUrl,
    "",
    "If you chose M-Pesa, check your phone for the STK Push PIN prompt."
  ];
  return lines.filter(Boolean).join("\n");
}

// ---------------------------------------------------------------------------
// Order creation (server-side, service role)
// ---------------------------------------------------------------------------

async function createOrderFromWhatsApp(fields: WhatsAppOrderFields, senderPhone: string): Promise<{ orderNumber: string; orderId: string; totalAmount: number } | null> {
  const db = getSupabaseAdmin();
  if (!db) {
    // Demo mode — simulate an order
    const orderNumber = `AYOTD-WA-${Date.now().toString().slice(-6)}`;
    const totalAmount = fields.fulfilmentType === "DELIVERY" ? KES_DELIVERY_FEE : 0;
    return { orderNumber, orderId: `demo-${orderNumber}`, totalAmount };
  }

  // 1. Upsert customer by phone
  const phoneForDb = fields.phone || senderPhone;
  const { data: customer, error: custErr } = await db
    .from("customers")
    .upsert({ full_name: fields.customerName || "WhatsApp Customer", phone: phoneForDb }, { onConflict: "phone" })
    .select("id")
    .single();

  if (custErr || !customer) {
    console.error("[WhatsApp Bot] Customer upsert error:", custErr);
    return null;
  }

  // 2. Try to match menu items for pricing
  const menuMatch = demoMenu.filter((m) => fields.itemsHint.toLowerCase().includes(m.name.toLowerCase()));
  let subtotal = 0;
  const lines: Array<{
    menu_item_id: string | null;
    item_name: string;
    quantity: number;
    unit_price: number;
    subtotal: number;
  }> = [];

  if (menuMatch.length > 0) {
    // Default quantity 1 for each matched item; a production bot could parse quantities
    for (const m of menuMatch) {
      const unitPrice = Number(m.price);
      subtotal += unitPrice;
      lines.push({
        menu_item_id: m.id.startsWith("meal-") ? null : m.id,
        item_name: m.name,
        quantity: 1,
        unit_price: unitPrice,
        subtotal: unitPrice
      });
    }
  } else {
    // No recognizable items — still create order with a placeholder line
    lines.push({
      menu_item_id: null,
      item_name: fields.itemsHint,
      quantity: 1,
      unit_price: 0,
      subtotal: 0
    });
  }

  const deliveryFee = fields.fulfilmentType === "DELIVERY" ? KES_DELIVERY_FEE : 0;
  const totalAmount = subtotal + deliveryFee;
  const orderNumber = `AYOTD-${Date.now().toString().slice(-8)}`;

  // 3. Create order
  const { data: order, error: orderErr } = await db
    .from("orders")
    .insert({
      order_number: orderNumber,
      customer_id: customer.id,
      source: "WHATSAPP_DM",
      status: "PENDING",
      fulfilment_type: fields.fulfilmentType,
      delivery_address: fields.fulfilmentType === "DELIVERY" ? fields.address : null,
      instructions: null,
      subtotal,
      delivery_fee: deliveryFee,
      total_amount: totalAmount,
      payment_status: fields.paymentMethod === "MPESA" ? "PENDING" : "PENDING"
    })
    .select("id, order_number")
    .single();

  if (orderErr || !order) {
    console.error("[WhatsApp Bot] Order insert error:", orderErr);
    return null;
  }

  // 4. Insert order items
  if (lines.length > 0) {
    await db.from("order_items").insert(lines.map((l) => ({ ...l, order_id: order.id })));
  }

  // 5. Payment record
  await db.from("payments").insert({
    order_id: order.id,
    method: fields.paymentMethod,
    amount: totalAmount,
    status: "PENDING"
  });

  // 6. Delivery record if delivery
  if (fields.fulfilmentType === "DELIVERY") {
    await db.from("deliveries").insert({ order_id: order.id, status: "UNASSIGNED" });
  }

  return { orderNumber: order.order_number, orderId: order.id, totalAmount };
}

// ---------------------------------------------------------------------------
// Main entry point: process an inbound WhatsApp message
// ---------------------------------------------------------------------------

export async function processInboundWhatsAppMessage(
  senderPhone: string,
  senderName: string | undefined,
  text: string
): Promise<WhatsAppBotResult> {
  const normalizedSender = formatKenyanPhone(senderPhone);
  const menu = demoMenu;
  const lower = text.trim().toLowerCase();

  // Greeting / help
  if (lower === "hi" || lower === "hello" || lower === "hey" || lower === "start" || lower === "menu") {
    return {
      handled: true,
      reply: `*Welcome to ${BOT_NAME} 🍽️*\n\nI can help you order food directly on WhatsApp.\n\nSend me your order in one message, for example:\n\n_2 Chicken Pilau, John Doe, 0712345678, deliver to Hall 4 Room 218, pay M-Pesa_\n\nOr type "menu" to see what's available.`
    };
  }

  // Resume or start conversation state
  let state = conversationState.get(normalizedSender);

  if (!state) {
    // Fresh attempt: parse everything from this message
    state = {
      ...parseOrderFromWhatsAppText(text, menu),
      fulfilmentType: detectFulfilment(text),
      paymentMethod: detectPayment(text),
      step: 0
    };

    // Use sender name if we didn't extract one
    if (!state.customerName && senderName) {
      state.customerName = senderName;
    }
    // Use sender phone if we didn't extract one
    if (!state.phone) {
      state.phone = normalizedSender;
    }

    const missing = missingFieldsForOrder(state);
    if (missing.length === 0) {
      // All fields present — create order immediately
      const created = await createOrderFromWhatsApp(state, normalizedSender);
      if (created) {
        conversationState.delete(normalizedSender);
        const reply = buildConfirmationReply(created.orderNumber, created.totalAmount, state);
        return { handled: true, reply, orderNumber: created.orderNumber, orderId: created.orderId };
      }
      return { handled: false, reply: "Sorry, I couldn't place your order right now. Please try again or call us." };
    }

    // Missing fields — store state and ask
    conversationState.set(normalizedSender, state);
    return {
      handled: true,
      reply: buildClarificationReply(state, missing)
    };
  }

  // We have an in-progress conversation. Fill in the missing field based on step.
  const missing = missingFieldsForOrder(state);
  const currentMissing = missing[0];

  switch (currentMissing) {
    case "items":
      state.itemsHint = text.trim();
      state.fulfilmentType = detectFulfilment(text);
      state.paymentMethod = detectPayment(text);
      break;
    case "name":
      state.customerName = extractName(text) || text.trim();
      break;
    case "phone": {
      const p = extractPhone(text);
      state.phone = p ? p : normalizedSender;
      break;
    }
    case "address":
      state.address = extractAddress(text) || text.trim();
      state.fulfilmentType = "DELIVERY";
      break;
  }

  const stillMissing = missingFieldsForOrder(state);
  conversationState.set(normalizedSender, state);

  if (stillMissing.length === 0) {
    // All fields collected — create order
    const created = await createOrderFromWhatsApp(state, normalizedSender);
    if (created) {
      conversationState.delete(normalizedSender);
      const reply = buildConfirmationReply(created.orderNumber, created.totalAmount, state);
      return { handled: true, reply, orderNumber: created.orderNumber, orderId: created.orderId };
    }
    return { handled: false, reply: "Sorry, I couldn't place your order right now. Please try again or call us." };
  }

  return {
    handled: true,
    reply: buildClarificationReply(state, stillMissing)
  };
}

// ---------------------------------------------------------------------------
// Send order status update to customer via WhatsApp (used by admin flows)
// ---------------------------------------------------------------------------

export async function sendOrderStatusUpdate(
  customerPhone: string,
  orderNumber: string,
  status: string,
  customerName: string,
  totalAmount: number,
  fulfilmentType: "DELIVERY" | "PICKUP",
  deliveryAddress?: string | null,
  riderName?: string,
  riderPhone?: string
): Promise<void> {
  const config = getWhatsAppConfig();
  if (!config.isConfigured) {
    console.log(`[WhatsApp Bot Mock] Status update to ${customerPhone}: Order ${orderNumber} is now ${status}`);
    return;
  }

  const trackUrl = `${APP_URL}/track?order=${encodeURIComponent(orderNumber)}`;

  let message = "";
  switch (status) {
    case "PENDING":
      message = `*AYOTD Order Received*\n\nHello ${customerName}, your order *${orderNumber}* (${kes(totalAmount)}) has been received and is being prepared.\nTrack: ${trackUrl}`;
      break;
    case "ACCEPTED":
    case "PREPARING":
    case "READY":
      message = `*AYOTD Order Update*\n\nYour order *${orderNumber}* is being prepared and will be ready soon.\n${fulfilmentType === "PICKUP" ? "Ready for collection at our counter." : "Out for delivery soon."}\nTrack: ${trackUrl}`;
      break;
    case "OUT_FOR_DELIVERY":
      message = `*AYOTD Out for Delivery!*\n\n🚀 Your order *${orderNumber}* is on its way to ${deliveryAddress || "your address"}.\n${riderName ? `Runner: ${riderName}` : ""}\nTrack: ${trackUrl}`;
      break;
    case "COMPLETED":
      message = `*AYOTD Order Delivered!*\n\nYour order *${orderNumber}* has been delivered. Enjoy your meal!`;
      break;
    case "CANCELLED":
      message = `*AYOTD Order Cancelled*\n\nYour order *${orderNumber}* has been cancelled. Contact us for any refund queries.`;
      break;
    default:
      return;
  }

  await sendWhatsAppMessage(formatKenyanPhone(customerPhone), message);
}
