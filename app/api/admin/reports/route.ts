import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { isStaffAuthorized } from "@/lib/admin-auth";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!isStaffAuthorized(req)) return NextResponse.json({ error: "Staff authentication required." }, { status: 401 });
  const db = getSupabaseAdmin();
  if (!db) return NextResponse.json({ error: "Database is not configured." }, { status: 503 });
  const { data, error } = await db.from("analytics_reports").select("id, title, period_start, period_end, snapshot, created_at").order("created_at", { ascending: false }).limit(50);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ reports: data || [] }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request) {
  if (!isStaffAuthorized(req)) return NextResponse.json({ error: "Staff authentication required." }, { status: 401 });
  const db = getSupabaseAdmin();
  if (!db) return NextResponse.json({ error: "Database is not configured." }, { status: 503 });
  const body = await req.json().catch(() => ({}));
  const periodStart = typeof body.periodStart === "string" ? body.periodStart : null;
  const periodEnd = new Date().toISOString();
  try {
    const allOrders: any[] = [];
    for (let offset = 0; ; offset += 1000) {
      let query = db.from("orders").select("id, order_number, source, status, total_amount, created_at, payment_status, payments(method, amount, status), order_items(item_name, quantity, unit_price, subtotal)").order("created_at", { ascending: true }).range(offset, offset + 999);
      if (periodStart) query = query.gte("created_at", periodStart);
      query = query.lte("created_at", periodEnd);
      const { data, error } = await query;
      if (error) throw new Error(error.message);
      allOrders.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    const excluded = allOrders.filter(o => ["CANCELLED", "REJECTED"].includes(o.status));
    const valid = allOrders.filter(o => !["CANCELLED", "REJECTED"].includes(o.status));
    const gross = valid.reduce((sum, o) => sum + Number(o.total_amount || 0), 0);
    const mpesa = valid.filter(o => o.payments?.some((p: any) => p.method === "MPESA" && p.status === "PAID")).reduce((sum, o) => sum + Number(o.total_amount || 0), 0);
    const cash = valid.filter(o => o.payments?.some((p: any) => p.method === "CASH" && p.status === "PAID")).reduce((sum, o) => sum + Number(o.total_amount || 0), 0);
    const sourceCounts: Record<string, number> = {};
    const itemTotals: Record<string, { quantity: number; revenue: number }> = {};
    for (const order of allOrders) {
      sourceCounts[order.source || "UNKNOWN"] = (sourceCounts[order.source || "UNKNOWN"] || 0) + 1;
      if (!["CANCELLED", "REJECTED"].includes(order.status)) for (const item of order.order_items || []) {
        const name = item.item_name;
        itemTotals[name] ||= { quantity: 0, revenue: 0 };
        itemTotals[name].quantity += Number(item.quantity || 0);
        itemTotals[name].revenue += Number(item.subtotal || Number(item.unit_price || 0) * Number(item.quantity || 0));
      }
    }
    const snapshot = {
      periodStart, periodEnd, totalOrders: allOrders.length, completedOrders: allOrders.filter(o => o.status === "COMPLETED").length,
      cancelledOrders: excluded.length, grossRevenue: gross, averageOrderValue: valid.length ? Math.round(gross / valid.length) : 0,
      mpesaRevenue: mpesa, cashRevenue: cash, sourceCounts, topItems: Object.entries(itemTotals).map(([name, v]) => ({ name, ...v })).sort((a, b) => b.quantity - a.quantity).slice(0, 10)
    };
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 120) : `AYOTD Report — ${new Date(periodEnd).toLocaleDateString("en-KE")}`;
    const { data: report, error } = await db.from("analytics_reports").insert({ title, period_start: periodStart, period_end: periodEnd, snapshot }).select("id, title, period_start, period_end, snapshot, created_at").single();
    if (error) throw new Error(error.message);
    return NextResponse.json({ success: true, report }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not archive analytics report." }, { status: 500 });
  }
}