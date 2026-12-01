import { sendWhatsAppMessage, getWhatsAppConfig } from "./whatsapp";
import { formatKenyanPhone, kes, KES_DELIVERY_FEE } from "./money";
import { getSupabaseAdmin } from "./supabase/server";
import { validateKenyanPhone } from "./validation";
import { getDemoMenu } from "./demo-menu";
import { invalidatePrefix } from "./fast-cache";
import { getDarajaConfig, initiateSTKPush } from "./daraja";
import type { MenuItem } from "./types";

/**
 * AYOTD WhatsApp Ordering Bot (Meta WhatsApp Cloud API)
 *
 * Full student order management on WhatsApp:
 *   - `menu` / `hi`: View live available meals & prices from Supabase
 *   - Free-text or numbered ordering with quantities (e.g. "2 Chicken Pilau" or "2x #1")
 *   - Multi-turn follow-up for missing name, phone, or delivery address
 *   - Automatic M-Pesa STK Push initiation when M-Pesa is chosen
 *   - `track` / `track AYOTD-...`: Live order status tracking right inside WhatsApp
 *   - `cancel` / `cancel AYOTD-...`: Reset current order flow or cancel a pending order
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

export interface MatchedOrderLine {
  item: MenuItem;
  quantity: number;
}

// ---------------------------------------------------------------------------
// In-memory conversation state for multi-turn ordering
// ---------------------------------------------------------------------------

const conversationState = new Map<string, WhatsAppOrderFields & { step: number }>();

const BOT_NAME = "AYOTD";

function getAppUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
}

// ---------------------------------------------------------------------------
// Live menu helper
// ---------------------------------------------------------------------------

async function fetchLiveMenu(): Promise<MenuItem[]> {
  const db = getSupabaseAdmin();
  if (!db) {
    return getDemoMenu().filter((m) => m.is_available);
  }

  try {
    const { data, error } = await db
      .from("menu_items")
      .select("id, name, description, price, image_url, is_available, is_active, category_id, categories(id, name)")
      .eq("is_active", true)
      .eq("is_available", true)
      .order("name", { ascending: true });

    if (error || !data || data.length === 0) {
      return getDemoMenu().filter((m) => m.is_available);
    }

    return data.map((item: any) => ({
      id: item.id,
      name: item.name,
      description: item.description || "",
      price: Number(item.price),
      image_url: item.image_url || undefined,
      category_id: item.category_id,
      category: item.categories?.name || "Main meals",
      is_available: item.is_available,
      is_active: item.is_active
    }));
  } catch {
    return getDemoMenu().filter((m) => m.is_available);
  }
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

function normalizePhone(raw: string): string | null {
  const v = validateKenyanPhone(raw);
  return v.isValid ? v.normalized : null;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
    /(?:hall|hostel|block|room|house|estate|est\.|near|stage|gate)\s+([^,\n\.]{2,60})/i
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) return m[0].trim();
  }
  return null;
}

/**
 * Matches menu items by exact name OR menu index (#1, #2, etc.) and extracts quantities.
 */
export function extractOrderLines(text: string, menu: MenuItem[]): MatchedOrderLine[] {
  const lower = text.toLowerCase();
  const matchedMap = new Map<string, MatchedOrderLine>();

  // 1. Check numbered item selections like "2x #1", "2 #1", "#1", "1x #3"
  const numPattern = /(?:(\d+)\s*(?:x|\*)?\s*)?#(\d+)\b/gi;
  let numMatch: RegExpExecArray | null;
  while ((numMatch = numPattern.exec(text)) !== null) {
    const qty = Math.min(50, Math.max(1, Number(numMatch[1]) || 1));
    const idx = Number(numMatch[2]) - 1;
    if (idx >= 0 && idx < menu.length) {
      const item = menu[idx];
      const existing = matchedMap.get(item.id);
      matchedMap.set(item.id, {
        item,
        quantity: Math.min(50, (existing?.quantity || 0) + qty)
      });
    }
  }

  // 2. Match menu items by name with optional prefix or suffix quantity
  for (const item of menu) {
    const itemNameLower = item.name.toLowerCase();
    if (!lower.includes(itemNameLower)) continue;

    const escaped = escapeRegExp(itemNameLower);
    const prefixRegex = new RegExp(`(\\d+)\\s*(?:x|\\*|plates? of|pieces? of|pcs? of|cups? of|orders? of)?\\s*${escaped}`, "i");
    const suffixRegex = new RegExp(`${escaped}\\s*(?:x|\\*)\\s*(\\d+)`, "i");

    const pre = lower.match(prefixRegex);
    const suf = lower.match(suffixRegex);
    const qty = Math.min(50, Math.max(1, Number(pre?.[1] || suf?.[1]) || 1));

    const existing = matchedMap.get(item.id);
    if (!existing) {
      matchedMap.set(item.id, { item, quantity: qty });
    }
  }

  return Array.from(matchedMap.values());
}

function extractItems(text: string, menu: MenuItem[]): { itemsHint: string; matched: MenuItem[] } {
  const lines = extractOrderLines(text, menu);
  if (lines.length > 0) {
    return {
      itemsHint: lines.map((l) => `${l.quantity}x ${l.item.name}`).join(", "),
      matched: lines.map((l) => l.item)
    };
  }

  let hint = text.trim();
  const qtyMatches = text.match(/(\d+)\s*(?:x|plates of|pieces of|pcs of|of)\s+([^,\n\.]{2,40})/gi);
  if (qtyMatches) {
    hint = qtyMatches.join("; ");
  }

  return { itemsHint: hint, matched: [] };
}

function detectFulfilment(text: string): "DELIVERY" | "PICKUP" {
  const lower = text.toLowerCase();
  if (lower.includes("pickup") || lower.includes("pick up") || lower.includes("collect") || lower.includes("counter")) {
    return "PICKUP";
  }
  const deliveryKeywords = ["deliver", "delivery", "hostel", "room", "hall", "block", "address", "doorstep", "stage"];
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
  const { itemsHint } = extractItems(text, menu);

  return {
    itemsHint,
    customerName: extractName(text) || undefined,
    phone: extractPhone(text) || undefined,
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

function buildMenuReply(menu: MenuItem[]): string {
  const lines = [`*AYOTD Today's Menu* 🍽️`, ""];

  menu.forEach((item, index) => {
    lines.push(`${index + 1}. *${item.name}* — ${kes(Number(item.price))}`);
  });

  lines.push("");
  lines.push("To order, reply with meal names or numbers, for example:");
  lines.push("_2x #1, #2, John Doe, deliver to Hall 4 Room 218, M-Pesa_");
  lines.push("");
  lines.push("Type *track* to check an active order or *cancel* to start over.");
  return lines.join("\n");
}

function buildClarificationReply(fields: WhatsAppOrderFields, missing: string[]): string {
  const lines = [`*AYOTD Order Bot* 🍽️`, ""];
  lines.push("I received your message, but I need a few more details to place your order:");

  const fieldLabels: Record<string, string> = {
    items: "🍛 What would you like to order? (Reply *menu* to browse items)",
    name: "👤 Your full name",
    phone: "📞 Your phone number (e.g. 0712345678)",
    address: "📍 Your delivery address (e.g. Hall 4, Room 218)"
  };

  for (const field of missing) {
    lines.push(`• ${fieldLabels[field]}`);
  }

  lines.push("");
  lines.push("Reply with the missing details (or type *cancel* to reset).");
  return lines.join("\n");
}

function buildConfirmationReply(
  orderNumber: string,
  totalAmount: number,
  fields: WhatsAppOrderFields,
  stkTriggered: boolean
): string {
  const trackUrl = `${getAppUrl()}/track?order=${encodeURIComponent(orderNumber)}`;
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
    `Total: *${kes(totalAmount)}*`,
    "",
    stkTriggered
      ? "📲 An M-Pesa STK Push PIN prompt has been sent to your phone!"
      : fields.paymentMethod === "MPESA"
      ? "Please complete M-Pesa payment via STK push or upon delivery."
      : "Pay with Cash on collection/delivery.",
    "",
    "Track your order here or reply *track*:",
    trackUrl
  ];
  return lines.filter(Boolean).join("\n");
}

// ---------------------------------------------------------------------------
// Order Tracking & Cancellation via WhatsApp
// ---------------------------------------------------------------------------

async function handleTrackCommand(senderPhone: string, rawText: string): Promise<WhatsAppBotResult> {
  const db = getSupabaseAdmin();
  if (!db) {
    return {
      handled: true,
      reply: `*AYOTD Order Tracker*\n\nLive tracking is available at:\n${getAppUrl()}/track`
    };
  }

  const refMatch = rawText.match(/AYOTD-[A-Z0-9-]{4,30}/i);
  let orderQuery = db
    .from("orders")
    .select(
      `
      id, order_number, status, fulfilment_type, delivery_address, total_amount, payment_status, created_at,
      customers!inner(phone, full_name),
      order_items(item_name, quantity, unit_price)
    `
    )
    .order("created_at", { ascending: false })
    .limit(1);

  if (refMatch) {
    orderQuery = orderQuery.eq("order_number", refMatch[0].toUpperCase());
  } else {
    const altLocal = "0" + senderPhone.slice(3);
    orderQuery = orderQuery.in("customers.phone", [senderPhone, altLocal]);
  }

  const { data: rows, error } = await orderQuery;

  if (error || !rows || rows.length === 0) {
    return {
      handled: true,
      reply: refMatch
        ? `Sorry, I couldn't find order *${refMatch[0].toUpperCase()}*. Check the order code or type *menu* to place a new order.`
        : "You don't have any recent orders linked to this phone number. Type *menu* to place an order!"
    };
  }

  const order: any = rows[0];
  const itemLines = (order.order_items || [])
    .map((it: any) => `  • ${it.quantity}× ${it.item_name}`)
    .join("\n");

  const statusLabels: Record<string, string> = {
    PENDING: "⏳ Pending Kitchen Confirmation",
    ACCEPTED: "👨‍🍳 Accepted by Kitchen",
    PREPARING: "🔥 Currently Cooking",
    READY: "✅ Ready!",
    OUT_FOR_DELIVERY: "🚀 Out for Delivery",
    COMPLETED: "🎉 Delivered & Completed",
    CANCELLED: "❌ Cancelled"
  };

  const trackUrl = `${getAppUrl()}/track?order=${encodeURIComponent(order.order_number)}`;
  const reply = [
    `*📦 Order Status — ${order.order_number}*`,
    "",
    `Status: *${statusLabels[order.status] || order.status}*`,
    `Payment: ${order.payment_status}`,
    `Total: *${kes(Number(order.total_amount))}*`,
    order.delivery_address ? `Address: ${order.delivery_address}` : "",
    itemLines ? `\n*Items:*\n${itemLines}` : "",
    "",
    `Live Radar: ${trackUrl}`
  ]
    .filter(Boolean)
    .join("\n");

  return { handled: true, reply, orderNumber: order.order_number, orderId: order.id };
}

async function handleCancelOrderCommand(senderPhone: string, rawText: string): Promise<WhatsAppBotResult> {
  if (conversationState.has(senderPhone)) {
    conversationState.delete(senderPhone);
    return {
      handled: true,
      reply: "Your current order draft has been cancelled. Type *menu* anytime to start fresh!"
    };
  }

  const db = getSupabaseAdmin();
  if (!db) {
    return {
      handled: true,
      reply: "No active order draft to cancel. Type *menu* to start a new order."
    };
  }

  const refMatch = rawText.match(/AYOTD-[A-Z0-9-]{4,30}/i);
  const altLocal = "0" + senderPhone.slice(3);

  let query = db
    .from("orders")
    .select("id, order_number, status, customers!inner(phone)")
    .order("created_at", { ascending: false })
    .limit(1);

  if (refMatch) {
    query = query.eq("order_number", refMatch[0].toUpperCase());
  } else {
    query = query.in("customers.phone", [senderPhone, altLocal]);
  }

  const { data: rows } = await query;
  const order: any = rows?.[0];

  if (!order) {
    return {
      handled: true,
      reply: "I couldn't find an active order to cancel. Type *menu* to browse food."
    };
  }

  if (order.status !== "PENDING") {
    return {
      handled: true,
      reply: `Order *${order.order_number}* is already *${order.status}* and cannot be self-cancelled. Please contact kitchen staff for help.`
    };
  }

  await db.from("orders").update({ status: "CANCELLED" }).eq("id", order.id);
  await db.from("order_status_history").insert({
    order_id: order.id,
    old_status: "PENDING",
    new_status: "CANCELLED",
    note: "Cancelled by customer via WhatsApp Bot"
  });
  invalidatePrefix("orders:");

  return {
    handled: true,
    orderNumber: order.order_number,
    orderId: order.id,
    reply: `Order *${order.order_number}* has been cancelled. Type *menu* whenever you'd like to order again.`
  };
}

// ---------------------------------------------------------------------------
// Order creation (server-side, service role)
// ---------------------------------------------------------------------------

async function createOrderFromWhatsApp(
  fields: WhatsAppOrderFields,
  senderPhone: string,
  menu: MenuItem[]
): Promise<{ orderNumber: string; orderId: string; totalAmount: number; stkTriggered: boolean } | null> {
  const matchedLines = extractOrderLines(fields.itemsHint, menu);
  let subtotal = 0;

  const lines: Array<{
    menu_item_id: string | null;
    item_name: string;
    quantity: number;
    unit_price: number;
    subtotal: number;
  }> = [];

  if (matchedLines.length > 0) {
    for (const entry of matchedLines) {
      const unitPrice = Number(entry.item.price);
      const lineSub = unitPrice * entry.quantity;
      subtotal += lineSub;
      lines.push({
        menu_item_id: entry.item.id.startsWith("meal-") ? null : entry.item.id,
        item_name: entry.item.name,
        quantity: entry.quantity,
        unit_price: unitPrice,
        subtotal: lineSub
      });
    }
  } else {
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

  const db = getSupabaseAdmin();
  if (!db) {
    const orderNumber = `AYOTD-WA-${Date.now().toString().slice(-6)}`;
    return { orderNumber, orderId: `demo-${orderNumber}`, totalAmount, stkTriggered: false };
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

  const orderNumber = `AYOTD-${Date.now().toString().slice(-8)}`;

  // 2. Create order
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
      payment_status: "PENDING"
    })
    .select("id, order_number")
    .single();

  if (orderErr || !order) {
    console.error("[WhatsApp Bot] Order insert error:", orderErr);
    return null;
  }

  // 3. Insert order items
  if (lines.length > 0) {
    await db.from("order_items").insert(lines.map((l) => ({ ...l, order_id: order.id })));
  }

  // 4. Initial status history
  await db.from("order_status_history").insert({
    order_id: order.id,
    old_status: null,
    new_status: "PENDING",
    note: "Order placed via Meta WhatsApp Ordering Bot"
  });

  // 5. Payment record & optional automatic Daraja STK Push
  const { data: payment } = await db
    .from("payments")
    .insert({
      order_id: order.id,
      method: fields.paymentMethod,
      amount: totalAmount,
      status: "PENDING"
    })
    .select("id")
    .single();

  let stkTriggered = false;
  if (fields.paymentMethod === "MPESA" && totalAmount > 0 && getDarajaConfig().isConfigured) {
    const stkRes = await initiateSTKPush({
      phone: phoneForDb,
      amount: Math.round(totalAmount),
      orderNumber: order.order_number,
      description: `AYOTD ${order.order_number}`
    }).catch(() => ({ success: false as const }));

    if (stkRes.success && "checkoutRequestId" in stkRes && stkRes.checkoutRequestId && payment) {
      stkTriggered = true;
      await db.from("payments").update({ status: "PROCESSING" }).eq("id", payment.id);
      await db.from("mpesa_transactions").insert({
        payment_id: payment.id,
        checkout_request_id: stkRes.checkoutRequestId,
        merchant_request_id: stkRes.merchantRequestId || null,
        phone_number: phoneForDb
      });
    }
  }

  // 6. Delivery record if delivery
  if (fields.fulfilmentType === "DELIVERY") {
    await db.from("deliveries").insert({ order_id: order.id, status: "UNASSIGNED" });
  }

  invalidatePrefix("orders:");

  return { orderNumber: order.order_number, orderId: order.id, totalAmount, stkTriggered };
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
  const menu = await fetchLiveMenu();
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();

  // 1. Cancellation / reset commands
  if (lower === "cancel" || lower === "reset" || lower === "restart" || lower === "stop" || lower.startsWith("cancel ayotd-")) {
    return handleCancelOrderCommand(normalizedSender, trimmed);
  }

  // 2. Tracking commands
  if (
    lower === "track" ||
    lower === "status" ||
    lower === "my order" ||
    lower.startsWith("track ") ||
    /^ayotd-[a-z0-9-]{4,30}$/i.test(trimmed)
  ) {
    return handleTrackCommand(normalizedSender, trimmed);
  }

  // 3. Menu request
  if (lower === "menu" || lower === "food" || lower === "meals" || lower === "price" || lower === "prices") {
    return {
      handled: true,
      reply: buildMenuReply(menu)
    };
  }

  // 4. Greeting / help
  if (lower === "hi" || lower === "hello" || lower === "hey" || lower === "start" || lower === "help") {
    return {
      handled: true,
      reply:
        `*Welcome to ${BOT_NAME} 🍽️*\n\n` +
        `Order meals, pay via M-Pesa, and track delivery right here on WhatsApp.\n\n` +
        `• Reply *menu* — browse today's meals & prices\n` +
        `• Reply with your order — e.g. _2 Chicken Pilau, Hall 4 Room 218, M-Pesa_\n` +
        `• Reply *track* — check your latest order status\n` +
        `• Reply *cancel* — cancel a draft or pending order`
    };
  }

  // 5. Resume or start conversation state
  let state = conversationState.get(normalizedSender);

  if (!state) {
    state = {
      ...parseOrderFromWhatsAppText(trimmed, menu),
      fulfilmentType: detectFulfilment(trimmed),
      paymentMethod: detectPayment(trimmed),
      step: 0
    };

    if (!state.customerName && senderName) {
      state.customerName = senderName;
    }
    if (!state.phone) {
      state.phone = normalizedSender;
    }

    const missing = missingFieldsForOrder(state);
    if (missing.length === 0) {
      const created = await createOrderFromWhatsApp(state, normalizedSender, menu);
      if (created) {
        conversationState.delete(normalizedSender);
        const reply = buildConfirmationReply(created.orderNumber, created.totalAmount, state, created.stkTriggered);
        return { handled: true, reply, orderNumber: created.orderNumber, orderId: created.orderId };
      }
      return { handled: true, reply: "Sorry, I couldn't place your order right now. Please try again or type *menu*." };
    }

    conversationState.set(normalizedSender, state);
    return {
      handled: true,
      reply: buildClarificationReply(state, missing)
    };
  }

  // 6. In-progress conversation: fill next missing field
  const missing = missingFieldsForOrder(state);
  const currentMissing = missing[0];

  switch (currentMissing) {
    case "items": {
      const parsedItems = extractItems(trimmed, menu);
      state.itemsHint = parsedItems.itemsHint;
      state.fulfilmentType = detectFulfilment(trimmed);
      state.paymentMethod = detectPayment(trimmed);
      break;
    }
    case "name":
      state.customerName = extractName(trimmed) || trimmed;
      break;
    case "phone": {
      const p = extractPhone(trimmed);
      state.phone = p || normalizedSender;
      break;
    }
    case "address":
      state.address = extractAddress(trimmed) || trimmed;
      state.fulfilmentType = "DELIVERY";
      break;
  }

  const stillMissing = missingFieldsForOrder(state);
  conversationState.set(normalizedSender, state);

  if (stillMissing.length === 0) {
    const created = await createOrderFromWhatsApp(state, normalizedSender, menu);
    if (created) {
      conversationState.delete(normalizedSender);
      const reply = buildConfirmationReply(created.orderNumber, created.totalAmount, state, created.stkTriggered);
      return { handled: true, reply, orderNumber: created.orderNumber, orderId: created.orderId };
    }
    return { handled: true, reply: "Sorry, I couldn't place your order right now. Please try again or type *menu*." };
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
  _riderPhone?: string
): Promise<void> {
  const config = getWhatsAppConfig();
  if (!config.isConfigured) {
    console.log(`[WhatsApp Bot Mock] Status update to ${customerPhone}: Order ${orderNumber} is now ${status}`);
    return;
  }

  const trackUrl = `${getAppUrl()}/track?order=${encodeURIComponent(orderNumber)}`;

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
      message = `*AYOTD Out for Delivery!*\n\n🚀 Your order *${orderNumber}* is on its way to ${deliveryAddress || "your address"}.\n${riderName ? `Runner: ${riderName}\n` : ""}Track: ${trackUrl}`;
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
