import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { isStaffAuthorized } from "@/lib/admin-auth";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!isStaffAuthorized(req)) return NextResponse.json({ error: "Staff authentication required." }, { status: 401 });
  const db = getSupabaseAdmin();
  if (!db) return NextResponse.json({ error: "Database is not configured." }, { status: 503 });
  const url = new URL(req.url);
  const periodStart = url.searchParams.get("from");
  try {
    const orders: any[] = [];
    for (let offset = 0; ; offset += 1000) {
      let query = db.from("orders").select("id, order_number, source, status, total_amount, created_at, payment_status, customers(full_name, phone), order_items(item_name, quantity, unit_price, subtotal), payments(method, amount, status)").order("created_at", { ascending: false }).range(offset, offset + 999);
      if (periodStart) query = query.gte("created_at", periodStart);
      const { data, error } = await query;
      if (error) throw new Error(error.message);
      orders.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    return NextResponse.json({ orders: orders.map(o => ({ ...o, customer: o.customers, items: o.order_items })) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not load analytics." }, { status: 500 });
  }
}