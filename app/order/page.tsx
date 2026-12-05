"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowRight, Check, Minus, Plus, Trash2, AlertCircle } from "lucide-react";
import type { Category, MenuItem } from "@/lib/types";
import { kes, KES_DELIVERY_FEE } from "@/lib/money";
import { validateKenyanPhone } from "@/lib/validation";
import "./order.css";

/**
 * Pickup/delivery is no longer a customer choice. This single value is sent to the
 * existing /api/orders endpoint exactly as the old checkout did ("PICKUP").
 * NOTE: the API only saves the address and adds the delivery fee when this is "DELIVERY".
 */
const FULFILMENT_TYPE = "PICKUP" as "PICKUP" | "DELIVERY";
const DELIVERY_FEE = FULFILMENT_TYPE === "DELIVERY" ? KES_DELIVERY_FEE : 0;

type Step = 1 | 2 | 3 | "done";
type Selected = Record<string, number>;
type SessionUser = { id: string; name: string; phone: string; isGuest: boolean };

const STEP_LABELS = ["Pick food", "Your basket", "Your details"];

function emojiFor(text: string): string {
  const t = text.toLowerCase();
  if (/(drink|juice|soda|tea|coffee|smoothie|water)/.test(t)) return "🥤";
  if (/(dessert|cake|sweet|ice)/.test(t)) return "🍰";
  if (/(snack|bite|samosa|chips|fries)/.test(t)) return "🍟";
  if (/(breakfast|egg|pancake)/.test(t)) return "🍳";
  if (/(chicken|biryani|pilau|rice)/.test(t)) return "🍛";
  return "🍽️";
}

function FoodPicture({ item, className }: { item: MenuItem; className: string }) {
  const [broken, setBroken] = useState(false);
  return (
    <div className={className} aria-hidden="true">
      <span>{emojiFor(`${item.name} ${item.category || ""}`)}</span>
      {item.image_url && !broken ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={item.image_url} alt="" loading="lazy" onError={() => setBroken(true)} />
      ) : null}
    </div>
  );
}

export default function OrderPage() {
  const [step, setStep] = useState<Step>(1);
  const [menu, setMenu] = useState<MenuItem[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [activeGroup, setActiveGroup] = useState("all");

  const [selected, setSelected] = useState<Selected>({});
  const [cartHydrated, setCartHydrated] = useState(false);
  const [droppedCount, setDroppedCount] = useState(0);

  const [form, setForm] = useState({ name: "", phone: "", address: "", instructions: "" });
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [orderNumber, setOrderNumber] = useState("");

  const headingRef = useRef<HTMLHeadingElement>(null);

  // Restore the basket from the same localStorage key the home page uses.
  useEffect(() => {
    try {
      const saved = localStorage.getItem("ayotd_cart");
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          const restored: Selected = {};
          parsed.forEach((line: { item?: { id?: string }; quantity?: number }) => {
            const id = line?.item?.id;
            const qty = Math.min(50, Math.max(1, Number(line?.quantity) || 1));
            if (id) restored[id] = qty;
          });
          setSelected(restored);
        }
      }
    } catch {
      // ignore broken storage
    } finally {
      setCartHydrated(true);
    }
  }, []);

  // Pre-fill details from a remembered profile or signed-in session (same sources as the old checkout).
  useEffect(() => {
    try {
      const stored = localStorage.getItem("ayotd_customer_profile");
      if (stored) {
        const p = JSON.parse(stored);
        setForm((prev) => ({
          ...prev,
          name: p.customerName || prev.name,
          phone: p.phone || prev.phone,
          address: p.address || prev.address
        }));
      }
    } catch {
      // ignore
    }
    fetch("/api/auth/me")
      .then((r) => r.json())
      .then((d) => {
        if (d?.authenticated && d.user) {
          const u = d.user as SessionUser;
          setUser(u);
          setForm((prev) => ({
            ...prev,
            name: u.isGuest ? prev.name : u.name || prev.name,
            phone: u.phone || prev.phone
          }));
        }
      })
      .catch(() => {});
  }, []);

  // Live menu from the shared database (via the existing /api/menu route).
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(false);
    fetch("/api/menu", { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw new Error("Menu request failed");
        return r.json();
      })
      .then((d) => {
        if (cancelled) return;
        setMenu(Array.isArray(d.items) ? d.items : []);
        setCategories(Array.isArray(d.categories) ? d.categories : []);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const visible = useMemo(
    () => menu.filter((m) => m.is_available !== false && m.is_active !== false),
    [menu]
  );

  // Drop saved items that are no longer on the menu, once the menu has loaded.
  useEffect(() => {
    if (!cartHydrated || loading || loadError) return;
    const ids = new Set(visible.map((m) => m.id));
    setSelected((prev) => {
      const next: Selected = {};
      let dropped = 0;
      Object.entries(prev).forEach(([id, qty]) => {
        if (ids.has(id)) next[id] = qty;
        else dropped += 1;
      });
      if (dropped > 0) setDroppedCount(dropped);
      return dropped > 0 ? next : prev;
    });
  }, [cartHydrated, loading, loadError, visible]);

  const lines = useMemo(
    () => visible.filter((m) => selected[m.id]).map((item) => ({ item, quantity: selected[item.id] })),
    [visible, selected]
  );
  const mealCount = lines.length;
  const itemCount = lines.reduce((s, l) => s + l.quantity, 0);
  const subtotal = lines.reduce((s, l) => s + l.item.price * l.quantity, 0);
  const total = subtotal + DELIVERY_FEE;

  // Keep the shared basket in sync so the home page and this page agree.
  useEffect(() => {
    if (!cartHydrated || loading || loadError || step === "done") return;
    try {
      localStorage.setItem("ayotd_cart", JSON.stringify(lines));
    } catch {
      // ignore
    }
  }, [lines, cartHydrated, loading, loadError, step]);

  // If the basket empties on a later step, go back to picking food.
  useEffect(() => {
    if ((step === 2 || step === 3) && !loading && mealCount === 0) setStep(1);
  }, [step, loading, mealCount]);

  // New step: scroll up and move focus to the heading (helps screen-reader users too).
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "smooth" });
    headingRef.current?.focus({ preventScroll: true });
  }, [step]);

  const groups = useMemo(() => {
    const map = new Map<string, { key: string; label: string; order: number }>();
    visible.forEach((item) => {
      const key = item.category_id || item.category || "other";
      if (!map.has(key)) {
        const cat = categories.find((c) => c.id === item.category_id);
        map.set(key, {
          key,
          label: cat?.name || item.category || "Meals",
          order: cat?.sort_order ?? 999
        });
      }
    });
    return Array.from(map.values()).sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
  }, [visible, categories]);

  const shownItems = useMemo(
    () =>
      activeGroup === "all"
        ? visible
        : visible.filter((m) => (m.category_id || m.category || "other") === activeGroup),
    [visible, activeGroup]
  );

  function toggle(id: string) {
    setSelected((prev) => {
      const next = { ...prev };
      if (next[id]) delete next[id];
      else next[id] = 1;
      return next;
    });
  }
  function changeQty(id: string, delta: number) {
    setSelected((prev) => {
      const q = (prev[id] || 0) + delta;
      if (q < 1 || q > 50) return prev;
      return { ...prev, [id]: q };
    });
  }
  function removeLine(id: string) {
    setSelected((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  // Field checks
  const phoneCheck = useMemo(() => validateKenyanPhone(form.phone), [form.phone]);
  const errors = {
    name: form.name.trim().length < 2 ? "Please tell us your name (at least 2 letters)." : "",
    phone: phoneCheck.isValid ? "" : phoneCheck.error || "Please enter a valid phone number, like 0712345678.",
    address: form.address.trim() ? "" : "Please tell us where to bring your food."
  };
  const show = (field: "name" | "phone" | "address") =>
    (touched[field] || submitAttempted) && errors[field] ? errors[field] : "";

  function profileSave() {
    try {
      localStorage.setItem(
        "ayotd_customer_profile",
        JSON.stringify({
          customerName: form.name.trim(),
          phone: form.phone.trim(),
          address: form.address.trim()
        })
      );
    } catch {
      // ignore
    }
  }

  async function placeOrder(e: React.FormEvent) {
    e.preventDefault();
    setSubmitAttempted(true);
    setErrorMessage("");
    if (errors.name || errors.phone || errors.address) {
      setErrorMessage("Please fill in the highlighted boxes.");
      return;
    }
    if (lines.length === 0) {
      setErrorMessage("Your basket is empty. Please pick some food first.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customerName: form.name,
          phone: phoneCheck.normalized,
          fulfilmentType: FULFILMENT_TYPE,
          address: form.address.trim(),
          instructions: form.instructions.trim() || undefined,
          paymentMethod: "CASH",
          guestId: user?.isGuest ? user.id : undefined,
          customerId: user && !user.isGuest ? user.id : undefined,
          items: lines.map((l) => ({ menuItemId: l.item.id, quantity: l.quantity }))
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "We couldn't place your order. Please try again.");
      profileSave();
      try {
        localStorage.removeItem("ayotd_cart");
      } catch {
        // ignore
      }
      setOrderNumber(data.orderNumber || "");
      setSelected({});
      setStep("done");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  const stepNumber = step === "done" ? 4 : step;

  return (
    <div className="ayotd-order">
      <header className="ao-header">
        <Link href="/" className="ao-brand" aria-label="AYOTD home">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo.jpg" alt="" />
          <span>AYOTD</span>
        </Link>
        <Link href="/track" className="ao-link">
          📦 Track my order
        </Link>
      </header>

      <main className="ao-main">
        {step !== "done" && (
          <ol className="ao-steps" aria-label="Order progress">
            {STEP_LABELS.map((label, i) => {
              const n = i + 1;
              const state = n < stepNumber ? "is-done" : n === stepNumber ? "is-current" : "";
              return (
                <li key={label} className="ao-step-wrap" style={{ display: "contents" }}>
                  {i > 0 && <span className="ao-step-bar" aria-hidden="true" />}
                  <span className={`ao-step ${state}`} aria-current={n === stepNumber ? "step" : undefined}>
                    <span className="ao-step-dot">{n < stepNumber ? <Check size={18} /> : n}</span>
                    <span className="ao-step-label">{label}</span>
                  </span>
                </li>
              );
            })}
          </ol>
        )}

        {/* STEP 1: pick food */}
        {step === 1 && (
          <section>
            <h1 className="ao-title" ref={headingRef} tabIndex={-1}>
              What are you hungry for? 😋
            </h1>
            <p className="ao-sub">Tap the foods you want. You can pick as many as you like!</p>

            {droppedCount > 0 && (
              <div className="ao-note" role="status">
                Some foods in your saved basket aren&apos;t available today, so we took them out.
              </div>
            )}

            {!loading && !loadError && groups.length > 1 && (
              <div className="ao-chips" role="group" aria-label="Food categories">
                <button className="ao-chip" aria-pressed={activeGroup === "all"} onClick={() => setActiveGroup("all")}>
                  🍴 Everything
                </button>
                {groups.map((g) => (
                  <button
                    key={g.key}
                    className="ao-chip"
                    aria-pressed={activeGroup === g.key}
                    onClick={() => setActiveGroup(g.key)}
                  >
                    {emojiFor(g.label)} {g.label}
                  </button>
                ))}
              </div>
            )}

            {loading ? (
              <div className="ao-grid" aria-busy="true" aria-label="Loading the menu">
                {[0, 1, 2, 3, 4, 5].map((n) => (
                  <div key={n} className="ao-skel" />
                ))}
              </div>
            ) : loadError ? (
              <div className="ao-empty">
                <div className="big">🙈</div>
                <h2>Oops! We couldn&apos;t load the menu</h2>
                <p className="ao-sub">Please check your internet and try again.</p>
                <div className="ao-done-actions">
                  <button className="ao-btn ao-btn-primary" onClick={() => setReloadKey((k) => k + 1)}>
                    Try again
                  </button>
                </div>
              </div>
            ) : visible.length === 0 ? (
              <div className="ao-empty">
                <div className="big">🍳</div>
                <h2>The kitchen is getting ready</h2>
                <p className="ao-sub">There are no meals on the menu right now. Please check back soon!</p>
              </div>
            ) : (
              <div className="ao-grid">
                {shownItems.map((item) => {
                  const checked = Boolean(selected[item.id]);
                  return (
                    <label key={item.id} className={`ao-food ${checked ? "is-selected" : ""}`}>
                      <input
                        type="checkbox"
                        className="ao-sr"
                        checked={checked}
                        onChange={() => toggle(item.id)}
                        aria-label={`${item.name}, ${kes(item.price)}`}
                      />
                      <FoodPicture item={item} className="ao-food-img" />
                      <span className="ao-check" aria-hidden="true">
                        <Check size={24} strokeWidth={3} />
                      </span>
                      <div className="ao-food-body">
                        <h3>{item.name}</h3>
                        {item.description ? <p>{item.description}</p> : null}
                        <div className="ao-food-foot">
                          <span className="ao-price">{kes(item.price)}</span>
                          <span className="ao-pick" aria-hidden="true">
                            {checked ? "✓ Added" : "Tap to add"}
                          </span>
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* STEP 2: basket */}
        {step === 2 && (
          <section>
            <h1 className="ao-title" ref={headingRef} tabIndex={-1}>
              Here&apos;s your basket 🧺
            </h1>
            <p className="ao-sub">Use the + and − buttons to choose how many of each you want.</p>

            <ul className="ao-list">
              {lines.map(({ item, quantity }) => (
                <li key={item.id} className="ao-row">
                  <FoodPicture item={item} className="ao-thumb" />
                  <div>
                    <div className="ao-row-name">{item.name}</div>
                    <div className="ao-row-each">{kes(item.price)} each</div>
                  </div>
                  <div className="ao-row-controls">
                    <div className="ao-stepper">
                      <button
                        type="button"
                        onClick={() => changeQty(item.id, -1)}
                        disabled={quantity <= 1}
                        aria-label={`One less ${item.name}`}
                      >
                        <Minus size={22} strokeWidth={3} />
                      </button>
                      <span className="ao-qty" aria-live="polite" aria-label={`${quantity} ${item.name}`}>
                        {quantity}
                      </span>
                      <button
                        type="button"
                        className="ao-plus"
                        onClick={() => changeQty(item.id, 1)}
                        disabled={quantity >= 50}
                        aria-label={`One more ${item.name}`}
                      >
                        <Plus size={22} strokeWidth={3} />
                      </button>
                    </div>
                    <span className="ao-line-total">{kes(item.price * quantity)}</span>
                    <button
                      type="button"
                      className="ao-remove"
                      onClick={() => removeLine(item.id)}
                      aria-label={`Remove ${item.name} from basket`}
                    >
                      <Trash2 size={18} /> Remove
                    </button>
                  </div>
                </li>
              ))}
            </ul>

            <div className="ao-card">
              <div className="ao-sum">
                <span>Food ({itemCount} {itemCount === 1 ? "item" : "items"})</span>
                <span>{kes(subtotal)}</span>
              </div>
              {DELIVERY_FEE > 0 && (
                <div className="ao-sum">
                  <span>Delivery</span>
                  <span>{kes(DELIVERY_FEE)}</span>
                </div>
              )}
              <div className="ao-sum is-total">
                <span>Total</span>
                <span>{kes(total)}</span>
              </div>
            </div>
          </section>
        )}

        {/* STEP 3: details */}
        {step === 3 && (
          <section>
            <h1 className="ao-title" ref={headingRef} tabIndex={-1}>
              Almost there! 🎉
            </h1>
            <p className="ao-sub">Just a few details so we know who and where to bring your food.</p>

            <form id="details-form" className="ao-form" onSubmit={placeOrder} noValidate>
              <div className="ao-field">
                <label htmlFor="ao-name">👤 Your name</label>
                <input
                  id="ao-name"
                  className="ao-input"
                  type="text"
                  autoComplete="name"
                  placeholder="e.g. Winnie Juma"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  onBlur={() => setTouched((t) => ({ ...t, name: true }))}
                  aria-invalid={Boolean(show("name"))}
                  aria-describedby="ao-name-msg"
                />
                <div id="ao-name-msg">{show("name") && <p className="ao-error">{show("name")}</p>}</div>
              </div>

              <div className="ao-field">
                <label htmlFor="ao-phone">📱 Your phone number</label>
                <input
                  id="ao-phone"
                  className="ao-input"
                  type="tel"
                  inputMode="numeric"
                  autoComplete="tel-national"
                  maxLength={10}
                  placeholder="0712345678"
                  value={form.phone}
                  onChange={(e) => {
                    let digits = e.target.value.replace(/\D/g, "");
                    if (digits.startsWith("254")) digits = "0" + digits.slice(3);
                    setForm({ ...form, phone: digits.slice(0, 10) });
                  }}
                  onBlur={() => setTouched((t) => ({ ...t, phone: true }))}
                  aria-invalid={Boolean(show("phone"))}
                  aria-describedby="ao-phone-msg"
                />
                <div id="ao-phone-msg">
                  {show("phone") ? (
                    <p className="ao-error">{show("phone")}</p>
                  ) : phoneCheck.isValid ? (
                    <p className="ao-ok">✓ Looks good</p>
                  ) : (
                    <p className="ao-hint">10 digits, like 0712345678. We&apos;ll use it if we need to reach you.</p>
                  )}
                </div>
              </div>

              <div className="ao-field">
                <label htmlFor="ao-address">📍 Where should we bring it?</label>
                <input
                  id="ao-address"
                  className="ao-input"
                  type="text"
                  autoComplete="off"
                  placeholder="e.g. Hall 4, Room 218"
                  value={form.address}
                  onChange={(e) => setForm({ ...form, address: e.target.value })}
                  onBlur={() => setTouched((t) => ({ ...t, address: true }))}
                  aria-invalid={Boolean(show("address"))}
                  aria-describedby="ao-address-msg"
                />
                <div id="ao-address-msg">{show("address") && <p className="ao-error">{show("address")}</p>}</div>
              </div>

              <div className="ao-field">
                <label htmlFor="ao-notes">
                  📝 Special instructions <span className="ao-opt">(optional)</span>
                </label>
                <textarea
                  id="ao-notes"
                  className="ao-input"
                  maxLength={500}
                  placeholder="e.g. No onions please, extra sauce"
                  value={form.instructions}
                  onChange={(e) => setForm({ ...form, instructions: e.target.value })}
                />
              </div>

              {errorMessage && (
                <div className="ao-alert" role="alert">
                  <AlertCircle size={22} style={{ flex: "none" }} />
                  <span>{errorMessage}</span>
                </div>
              )}
            </form>

            <div className="ao-card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <h2 style={{ fontSize: 21 }}>Your order</h2>
                <button type="button" className="ao-change" onClick={() => setStep(2)}>
                  Change
                </button>
              </div>
              <ul className="ao-recap">
                {lines.map(({ item, quantity }) => (
                  <li key={item.id}>
                    <span>
                      {quantity} × {item.name}
                    </span>
                    <span>{kes(item.price * quantity)}</span>
                  </li>
                ))}
              </ul>
              <div className="ao-sum is-total">
                <span>Total</span>
                <span>{kes(total)}</span>
              </div>
              <div className="ao-note">
                💵 {FULFILMENT_TYPE === "DELIVERY" ? "Pay cash when your food arrives." : "Pay cash when you collect your order."}
              </div>
            </div>
          </section>
        )}

        {/* DONE */}
        {step === "done" && (
          <section className="ao-done">
            {["🎉", "⭐", "🍽️", "✨", "🎊", "🍛"].map((e, i) => (
              <span
                key={i}
                className="ao-confetti"
                aria-hidden="true"
                style={{ left: `${8 + i * 17}%`, animationDelay: `${i * 0.5}s` }}
              >
                {e}
              </span>
            ))}
            <div className="ao-done-emoji" aria-hidden="true">
              🎉
            </div>
            <h1 className="ao-title" ref={headingRef} tabIndex={-1} style={{ marginTop: 12 }}>
              Yay! Your order is in!
            </h1>
            {orderNumber && (
              <div>
                <p className="ao-sub">Your order number is</p>
                <div className="ao-ordernum">{orderNumber}</div>
              </div>
            )}
            <p className="ao-sub" style={{ marginTop: 18 }}>
              The kitchen will get started soon. Keep your order number so you can follow it.
            </p>
            <div className="ao-done-actions">
              {orderNumber && (
                <Link href={`/track?order=${encodeURIComponent(orderNumber)}`} className="ao-btn ao-btn-primary">
                  Track my order <ArrowRight size={22} />
                </Link>
              )}
              <button
                type="button"
                className="ao-btn ao-btn-ghost"
                onClick={() => {
                  setSubmitAttempted(false);
                  setTouched({});
                  setOrderNumber("");
                  setStep(1);
                }}
              >
                Order something else
              </button>
            </div>
          </section>
        )}
      </main>

      {/* Sticky action bar: always shows the obvious next step */}
      {step !== "done" && (
        <div className="ao-bar">
          <div className="ao-bar-inner">
            {step === 1 && (
              <>
                <div className="ao-bar-info" aria-live="polite">
                  {mealCount === 0 ? (
                    "Pick at least one food to continue"
                  ) : (
                    <>
                      <strong>
                        {mealCount} {mealCount === 1 ? "food" : "foods"} picked
                      </strong>
                      {kes(subtotal)}
                    </>
                  )}
                </div>
                <div className="ao-bar-actions">
                  <button
                    type="button"
                    className="ao-btn ao-btn-primary"
                    disabled={mealCount === 0}
                    onClick={() => setStep(2)}
                  >
                    Continue <ArrowRight size={22} />
                  </button>
                </div>
              </>
            )}
            {step === 2 && (
              <>
                <div className="ao-bar-info">
                  <strong>{kes(total)}</strong>
                  {itemCount} {itemCount === 1 ? "item" : "items"}
                </div>
                <div className="ao-bar-actions">
                  <button type="button" className="ao-btn ao-btn-ghost" onClick={() => setStep(1)}>
                    <ArrowLeft size={20} /> Add more
                  </button>
                  <button type="button" className="ao-btn ao-btn-primary" onClick={() => setStep(3)}>
                    Confirm basket <Check size={22} strokeWidth={3} />
                  </button>
                </div>
              </>
            )}
            {step === 3 && (
              <>
                <div className="ao-bar-info">
                  <strong>{kes(total)}</strong>
                  Total to pay
                </div>
                <div className="ao-bar-actions">
                  <button type="button" className="ao-btn ao-btn-ghost" onClick={() => setStep(2)} disabled={busy}>
                    <ArrowLeft size={20} /> Back
                  </button>
                  <button type="submit" form="details-form" className="ao-btn ao-btn-primary" disabled={busy}>
                    {busy ? "Placing order…" : "Place my order 🎉"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
