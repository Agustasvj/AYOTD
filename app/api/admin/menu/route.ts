import { NextResponse } from "next/server";
import { isStaffAuthorized } from "@/lib/admin-auth";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { menuItemSchema, categorySchema } from "@/lib/validation";
import { invalidateMenuCache } from "@/lib/menu-cache";
import { invalidatePrefix } from "@/lib/fast-cache";

export async function POST(req: Request) {
  if (!isStaffAuthorized(req)) return NextResponse.json({ error: "Staff authentication required." }, { status: 401 });
  const body = await req.json().catch(() => null);
  const type = body?.type; // 'category' or 'item'
  const db = getSupabaseAdmin();

  if (!db) return NextResponse.json({ error: "Database is not configured; changes cannot be saved." }, { status: 503 });

  try {
    if (type === "category") {
      const parsed = categorySchema.safeParse(body.data);
      if (!parsed.success) {
        return NextResponse.json({ error: "Invalid category data", details: parsed.error.flatten() }, { status: 400 });
      }

      const { data, error } = await db
        .from("categories")
        .insert({
          name: parsed.data.name,
          description: parsed.data.description || null,
          sort_order: parsed.data.sortOrder
        })
        .select()
        .single();

      if (error) throw new Error(error.message);
      invalidateMenuCache();
      return NextResponse.json({ success: true, category: data });
    } else {
      const parsed = menuItemSchema.safeParse(body.data);
      if (!parsed.success) {
        return NextResponse.json({ error: "Invalid meal data", details: parsed.error.flatten() }, { status: 400 });
      }

      const { data, error } = await db
        .from("menu_items")
        .insert({
          name: parsed.data.name,
          description: parsed.data.description || null,
          price: parsed.data.price,
          category_id: parsed.data.categoryId,
          image_url: parsed.data.imageUrl || null,
          is_available: parsed.data.isAvailable
        })
        .select()
        .single();

      if (error) throw new Error(error.message);
      invalidateMenuCache();
      return NextResponse.json({ success: true, item: data });
    }
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create menu item." },
      { status: 500 }
    );
  }
}

export async function PATCH(req: Request) {
  if (!isStaffAuthorized(req)) return NextResponse.json({ error: "Staff authentication required." }, { status: 401 });
  const body = await req.json().catch(() => null);
  const { id, is_available, price, name, description, is_active, category_id, image_url } = body || {};

  if (!id) {
    return NextResponse.json({ error: "Item ID is required" }, { status: 400 });
  }

  const db = getSupabaseAdmin();
  if (!db) return NextResponse.json({ error: "Database is not configured; changes cannot be saved." }, { status: 503 });

  try {
    const updatePayload: any = {};
    if (typeof is_available === "boolean") updatePayload.is_available = is_available;
    if (typeof is_active === "boolean") updatePayload.is_active = is_active;
    if (typeof price === "number") updatePayload.price = price;
    if (typeof name === "string") updatePayload.name = name;
    if (typeof description === "string") updatePayload.description = description;
    if (typeof category_id === "string") updatePayload.category_id = category_id;
    if (typeof image_url === "string") updatePayload.image_url = image_url;

    if (Object.keys(updatePayload).length === 0) return NextResponse.json({ error: "No valid fields supplied for update." }, { status: 400 });

    const { data, error } = await db.from("menu_items").update(updatePayload).eq("id", id).select("id, name, is_available, is_active, price, category_id, image_url, description").maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return NextResponse.json({ error: "Menu item was not found; no changes were saved." }, { status: 404 });

    invalidateMenuCache();
    invalidatePrefix("menu:");
    return NextResponse.json({ success: true, item: data });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update menu item." },
      { status: 500 }
    );
  }
}

export async function DELETE(req: Request) {
  if (!isStaffAuthorized(req)) return NextResponse.json({ error: "Staff authentication required." }, { status: 401 });
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  const type = url.searchParams.get("type") || "item";

  if (!id) {
    return NextResponse.json({ error: "Item ID is required for deletion" }, { status: 400 });
  }

  const db = getSupabaseAdmin();
  if (!db) return NextResponse.json({ error: "Database is not configured; deletion cannot be saved." }, { status: 503 });

  try {
    const table = type === "category" ? "categories" : "menu_items";
    const updateData = type === "category" ? { is_active: false } : { is_active: false, is_available: false };
    // Soft-delete keeps historical order references intact.
    const { data, error } = await db.from(table).update(updateData).eq("id", id).select("id").maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return NextResponse.json({ error: "Record not found; nothing was deleted." }, { status: 404 });
    invalidateMenuCache();
    invalidatePrefix("menu:");
    return NextResponse.json({ success: true, id, message: "Item archived from the active menu." });
  } catch (err) {
    console.error("Delete menu error:", err);
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to delete item." }, { status: 500 });
  }
}

