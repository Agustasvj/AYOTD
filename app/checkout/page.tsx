"use client";

import { useEffect, useMemo, useState, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import Link from "next/link";
import { SiteHeader } from "@/components/site-header";
import type { MenuItem } from "@/lib/types";
import { demoMenu } from "@/lib/demo-menu";
import { kes } from "@/lib/money";
import { validateKenyanPhone } from "@/lib/validation";
import {
  ArrowLeft,
  CheckCircle2,
  AlertCircle,
  ShieldCheck,
  PhoneCall,
  Loader2,
  Check,
  UserCheck,
  User,
  Sparkles,
  LogOut,
  Settings,
  Minus,
  Plus,
  ShoppingBag
} from "lucide-react";
import { AuthModal } from "@/components/auth-modal";
import { EditProfileModal } from "@/components/edit-profile-modal";

function CheckoutContent() {
  const router = useRouter();
  const params = useSearchParams();
  // Initialize with demoMenu so checkout items resolve instantly
  const [menu, setMenu] = useState<MenuItem[]>(demoMenu);
  const [menuLoading, setMenuLoading] = useState(false);

  useEffect(() => {
    fetch("/api/menu")
      .then((r) => r.json())
      .then((d) => {
        if (d.items && d.items.length > 0) {
          setMenu(d.items);
        }
      })
      .catch(() => {});
  }, []);

  // Restore items from localStorage if direct URL access without query param
  const [cachedCart, setCachedCart] = useState<{ item: MenuItem; quantity: number }[]>([]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("ayotd_cart");
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          setCachedCart(parsed);
        }
      }
    } catch {
      // ignore
    }
  }, []);

  // Parse items from query param or fallback to persisted cart
  const items = useMemo(() => {
    const raw = params.get("items") || "";
    if (raw) {
      return raw
        .split(",")
        .filter(Boolean)
        .map((part) => {
          const [id, qty] = part.split(":");
          const item = menu.find((x) => x.id === id);
          return item
            ? { item, quantity: Math.max(1, Number(qty) || 1) }
            : null;
        })
        .filter((x): x is { item: MenuItem; quantity: number } => Boolean(x));
    }
    return cachedCart;
  }, [params, menu, cachedCart]);

  // Keep a changeable copy so customers can adjust quantities before confirming.
  const [checkoutItems, setCheckoutItems] = useState<typeof items>([]);
  useEffect(() => {
    setCheckoutItems(items);
  }, [items]);

  function updateCheckoutQuantity(id: string, delta: number) {
    const updated = checkoutItems
      .map((line) => line.item.id === id
        ? { ...line, quantity: line.quantity + delta }
        : line)
      .filter((line) => line.quantity > 0);

    setCheckoutItems(updated);
    setCachedCart(updated);
    const updatedItemsParam = updated
      .map((line) => `${line.item.id}:${line.quantity}`)
      .join(",");
    router.replace(`/checkout?items=${encodeURIComponent(updatedItemsParam)}`, { scroll: false });
    try {
      localStorage.setItem("ayotd_cart", JSON.stringify(updated));
    } catch {
      // The current checkout remains usable if browser storage is unavailable.
    }
  }

  const subtotal = checkoutItems.reduce((s, x) => s + x.item.price * x.quantity, 0);

  const [form, setForm] = useState({
    customerName: "",
    phone: "",
    address: "",
    instructions: ""
  });
  const [hasCachedProfile, setHasCachedProfile] = useState(false);

  // Customer Auth Session state
  const [currentUser, setCurrentUser] = useState<{
    id: string;
    name: string;
    phone: string;
    isGuest: boolean;
  } | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [editProfileOpen, setEditProfileOpen] = useState(false);
  const [authDefaultTab, setAuthDefaultTab] = useState<"login" | "signup" | "guest">("login");

  // Fetch verified customer session from server
  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => r.json())
      .then((d) => {
        if (d.authenticated && d.user) {
          applyCustomerSession(d.user);
        } else {
          // Fallback to local storage cache if user previously saved
          try {
            const stored = localStorage.getItem("ayotd_customer_profile");
            if (stored) {
              const parsed = JSON.parse(stored);
              if (parsed.phone || parsed.customerName) {
                setHasCachedProfile(true);
                setForm((prev) => ({
                  ...prev,
                  customerName: parsed.customerName || prev.customerName,
                  phone: parsed.phone || prev.phone,
                  address: parsed.address || prev.address
                }));
              }
            }
          } catch {}
        }
      })
      .catch(() => {});
  }, []);

  function applyCustomerSession(user: {
    id: string;
    name: string;
    phone: string;
    isGuest: boolean;
  }) {
    setCurrentUser(user);
    setHasCachedProfile(true);
    setForm((prev) => ({
      ...prev,
      customerName: user.isGuest ? prev.customerName : (user.name || prev.customerName),
      phone: user.phone || prev.phone
    }));
  }

  async function handleLogout() {
    await fetch("/api/auth/me", { method: "POST" });
    setCurrentUser(null);
    setHasCachedProfile(false);
    setForm((prev) => ({ ...prev, customerName: "", phone: "", address: "" }));
    try {
      localStorage.removeItem("ayotd_customer_profile");
    } catch {}
  }

  // Save customer profile to localStorage
  function saveProfile(name: string, phone: string, address: string) {
    try {
      localStorage.setItem(
        "ayotd_customer_profile",
        JSON.stringify({
          customerName: name.trim(),
          phone: phone.trim(),
          address: address.trim()
        })
      );
      setHasCachedProfile(true);
    } catch {
      // ignore
    }
  }

  const grandTotal = subtotal;

  const phoneValidation = useMemo(
    () => (form.phone.trim() ? validateKenyanPhone(form.phone) : null),
    [form.phone]
  );

  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [stkPromptMessage, setStkPromptMessage] = useState("");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErrorMessage("");
    setStkPromptMessage("");

    if (checkoutItems.length === 0) {
      setErrorMessage("Your basket is empty. Please select food from the menu.");
      setBusy(false);
      return;
    }

    const phoneCheck = validateKenyanPhone(form.phone);
    if (!phoneCheck.isValid) {
      setErrorMessage(
        phoneCheck.error || "Please enter a valid Kenyan mobile number (e.g. 0712345678 or 0112345678)."
      );
      setBusy(false);
      return;
    }

    if (!form.address.trim()) {
      setErrorMessage("Please enter your address.");
      setBusy(false);
      return;
    }

    const payload = {
      customerName: form.customerName,
      phone: phoneCheck.normalized,
      fulfilmentType: "PICKUP",
      address: form.address.trim(),
      instructions: form.instructions.trim() || undefined,
      paymentMethod: "CASH",
      guestId: currentUser?.isGuest ? currentUser.id : undefined,
      customerId: currentUser && !currentUser.isGuest ? currentUser.id : undefined,
      items: checkoutItems.map((x) => ({
        menuItemId: x.item.id,
        quantity: x.quantity
      }))
    };

    try {
      // 1. Submit order to server
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || "Unable to place order.");
      }

      const orderNumber = data.orderNumber;
      const orderId = data.orderId;

      // Save customer profile to cache
      saveProfile(form.customerName, form.phone, form.address);

      // Clear persisted cart once order is confirmed
      try {
        localStorage.removeItem("ayotd_cart");
      } catch {
        // ignore
      }

      // Small delay so user can read message, then navigate to tracking
      setTimeout(() => {
        router.push(`/track?order=${encodeURIComponent(orderNumber)}`);
      }, 1500);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Something went wrong.");
      setBusy(false);
    }
  }

  return (
    <div className="container-shell py-8 sm:py-12 max-w-5xl">
      <Link
        href="/#menu"
        className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-400 hover:text-white mb-6"
      >
        <ArrowLeft size={14} /> Back to Menu
      </Link>

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-zinc-800">
        <div>
          <div className="eyebrow">Almost there · Step 2 of 2</div>
          <h1 className="text-3xl sm:text-4xl font-bold text-white mt-1">
            A few details, then we cook!
          </h1>
          <p className="text-zinc-400 text-xs sm:text-sm mt-2">
            Check your basket, tell us where to find you, and confirm your order.
          </p>
        </div>
      </div>

      {menuLoading ? (
        <div className="py-20 text-center text-zinc-500">
          <Loader2 className="animate-spin mx-auto mb-3" size={24} />
          Loading your order items...
        </div>
      ) : checkoutItems.length === 0 ? (
        <div className="panel p-12 text-center text-zinc-400 my-12 max-w-md mx-auto">
          <h2 className="text-xl font-bold text-white mb-2">No Items in Checkout</h2>
          <p className="text-xs text-zinc-500 mb-6">
            Please choose your meals from the menu first.
          </p>
          <Link href="/#menu" className="btn-primary text-xs px-6 py-3">
            Explore Our Menu
          </Link>
        </div>
      ) : (
        <div className="grid lg:grid-cols-[1.2fr_0.8fr] gap-8 mt-8">
          {/* Form Column */}
          <form onSubmit={handleSubmit} className="panel p-6 sm:p-8 space-y-6">
            {/* Session / Account Status Card */}
            <div className="p-4 rounded-xl bg-zinc-900/90 border border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              {currentUser && !currentUser.isGuest ? (
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-full bg-emerald-950/80 border border-emerald-800/60 flex items-center justify-center text-emerald-400 shrink-0">
                    <UserCheck size={18} />
                  </div>
                  <div>
                    <div className="text-xs font-bold text-white flex items-center gap-2">
                      <span>Signed in as {currentUser.name}</span>
                      <span className="text-[10px] bg-emerald-950 text-emerald-400 border border-emerald-800 px-2 py-0.5 rounded-full">
                        Saved Account
                      </span>
                    </div>
                    <div className="text-[11px] text-zinc-400 mt-0.5">
                      Your details and saved addresses are automatically filled.
                    </div>
                  </div>
                </div>
              ) : currentUser && currentUser.isGuest ? (
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-full bg-amber-950/80 border border-amber-800/60 flex items-center justify-center text-amber-400 shrink-0">
                    <Sparkles size={18} />
                  </div>
                  <div>
                    <div className="text-xs font-bold text-white flex items-center gap-2">
                      <span>Ordering as Guest</span>
                      <span className="text-[10px] font-mono bg-zinc-800 text-amber-300 px-2 py-0.5 rounded-full">
                        ID: {currentUser.id}
                      </span>
                    </div>
                    <div className="text-[11px] text-zinc-400 mt-0.5">
                      Temporary ID for one order.
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-full bg-zinc-800 flex items-center justify-center text-zinc-400 shrink-0">
                    <User size={18} />
                  </div>
                  <div>
                    <div className="text-xs font-bold text-zinc-200">
                      Have an account or want to save your details?
                    </div>
                    <div className="text-[11px] text-zinc-400 mt-0.5">
                      Sign in or create an account for 1-click orders and address book.
                    </div>
                  </div>
                </div>
              )}

              <div className="flex items-center gap-2 shrink-0">
                {currentUser ? (
                  <div className="flex items-center gap-2">
                    {!currentUser.isGuest && (
                      <button
                        type="button"
                        onClick={() => setEditProfileOpen(true)}
                        className="text-xs text-red-400 hover:text-red-300 font-semibold flex items-center gap-1 transition px-2 py-1 bg-red-950/40 border border-red-800/60 rounded-lg"
                      >
                        <Settings size={13} /> Edit Profile
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleLogout}
                      className="text-xs text-zinc-400 hover:text-red-400 flex items-center gap-1 transition px-2 py-1"
                    >
                      <LogOut size={13} /> Switch Account / Guest
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setAuthDefaultTab("login");
                        setAuthModalOpen(true);
                      }}
                      className="btn-secondary text-xs px-3 py-1.5"
                    >
                      Sign In
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAuthDefaultTab("guest");
                        setAuthModalOpen(true);
                      }}
                      className="text-xs text-red-400 hover:text-red-300 font-semibold px-2 py-1"
                    >
                      Guest Checkout
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Customer Information */}
            <div>
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-lg font-bold text-white">
                  Your details
                </h2>
              </div>
              <div className="grid sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-300 uppercase tracking-wider mb-2">
                    Full Name *
                  </label>
                  <input
                    required
                    type="text"
                    placeholder="e.g. John Doe"
                    value={form.customerName}
                    onChange={(e) => {
                      const val = e.target.value;
                      setForm({ ...form, customerName: val });
                      if (val.trim() && form.phone.trim()) {
                        saveProfile(val, form.phone, form.address);
                      }
                    }}
                    className="text-sm"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-300 uppercase tracking-wider mb-2">
                    Phone Number *
                  </label>
                  <input
                    required
                    type="tel"
                    inputMode="numeric"
                    maxLength={10}
                    placeholder="0712345678"
                    value={form.phone}
                    onChange={(e) => {
                      let digits = e.target.value.replace(/\D/g, "");
                      if (digits.startsWith("254")) {
                        digits = "0" + digits.slice(3);
                      }
                      const normalized = digits.slice(0, 10);
                      setForm({ ...form, phone: normalized });
                      if (form.customerName.trim() && normalized.length === 10) {
                        saveProfile(form.customerName, normalized, form.address);
                      }
                    }}
                    className={`text-sm ${
                      form.phone.length === 10
                        ? phoneValidation?.isValid
                          ? "border-emerald-600/80 focus:border-emerald-500"
                          : "border-rose-600/80 focus:border-rose-500"
                        : ""
                    }`}
                  />
                  <div className="min-h-[18px] mt-1">
                    {!form.phone ? (
                      <p className="text-[11px] text-zinc-500">
                        Enter your 10-digit number (e.g. 0712345678)
                      </p>
                    ) : form.phone.length < 10 ? (
                      <p className="text-[11px] text-amber-400 font-medium">
                        Number is too short ({form.phone.length}/10 digits)
                      </p>
                    ) : phoneValidation?.isValid ? (
                      <p className="text-[11px] text-emerald-400 font-medium flex items-center gap-1">
                        <Check size={12} /> {phoneValidation.carrier} ({phoneValidation.formatted})
                      </p>
                    ) : (
                      <p className="text-[11px] text-rose-400 font-medium">
                        {phoneValidation?.error || "Must start with 07 or 01"}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Address — captured separately from the customer's name and instructions */}
            <div className="pt-4 border-t border-zinc-800 space-y-3">
              <label className="block text-xs font-semibold text-zinc-300 uppercase tracking-wider mb-2">
                Address *
              </label>
              <textarea
                required
                rows={2}
                placeholder="e.g. Hall 4, Room 218, Moi University"
                value={form.address}
                onChange={(e) =>
                  setForm({ ...form, address: e.target.value })
                }
                className="text-sm resize-none"
              />
              <p className="text-[11px] text-zinc-500">
                Tell us where to bring your order. Include your hostel, building and room number.
              </p>
            </div>

            {/* Special instructions (optional) */}
            <div className="pt-4 border-t border-zinc-800 space-y-3">
              <label className="block text-xs font-semibold text-zinc-300 uppercase tracking-wider mb-2">
                Special instructions (optional)
              </label>
              <textarea
                rows={3}
                placeholder="e.g. Extra chilli, no onions, sauce on the side..."
                value={form.instructions}
                onChange={(e) =>
                  setForm({ ...form, instructions: e.target.value })
                }
                className="text-sm resize-none"
              />
              <p className="text-[11px] text-zinc-500">
                Let the kitchen know about spice, ingredients or anything else that matters.
              </p>
            </div>

            {/* Status / Errors */}
            {errorMessage && (
              <div className="p-4 rounded-xl bg-rose-950/40 border border-rose-800/60 text-rose-300 text-xs flex items-center gap-2">
                <AlertCircle size={16} className="shrink-0" />
                <span>{errorMessage}</span>
              </div>
            )}

            {stkPromptMessage && (
              <div className="p-4 rounded-xl bg-emerald-950/40 border border-emerald-800/60 text-emerald-300 text-xs flex items-center gap-2">
                <CheckCircle2 size={16} className="shrink-0" />
                <span>{stkPromptMessage}</span>
              </div>
            )}

            {/* Submit Button */}
            <button
              type="submit"
              disabled={busy}
              className="btn-primary w-full text-sm py-4 flex items-center justify-center gap-2 disabled:opacity-50"
            >
              {busy ? (
                <>
                  <Loader2 size={16} className="animate-spin" /> Processing Order...
                </>
              ) : (
                <>Place Order ({kes(grandTotal)})</>
              )}
            </button>
          </form>

          {/* Order Summary Column */}
          <aside className="panel p-6 sm:p-8 h-fit space-y-6">
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 rounded-2xl bg-red-950/70 border border-red-800/50 flex items-center justify-center text-red-300">
                <ShoppingBag size={19} />
              </div>
              <div>
                <h2 className="font-bold text-lg text-white">Your basket</h2>
                <p className="text-xs text-zinc-500">Change quantities with the − and + buttons</p>
              </div>
            </div>

            <div className="divide-y divide-zinc-800/80">
              {checkoutItems.map((x) => (
                <div key={x.item.id} className="py-4 flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-sm text-white">{x.item.name}</div>
                    <div className="text-xs text-zinc-500 mt-1">{kes(x.item.price)} each</div>
                    <div className="text-sm font-bold text-red-300 mt-1">
                      {kes(x.item.price * x.quantity)}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 rounded-full border border-zinc-700 bg-zinc-900 p-1">
                    <button
                      type="button"
                      onClick={() => updateCheckoutQuantity(x.item.id, -1)}
                      aria-label={`Remove one ${x.item.name}`}
                      className="h-9 w-9 rounded-full bg-zinc-800 hover:bg-zinc-700 flex items-center justify-center text-zinc-200 transition"
                    >
                      <Minus size={15} />
                    </button>
                    <span className="w-5 text-center text-sm font-bold text-white tabular-nums">
                      {x.quantity}
                    </span>
                    <button
                      type="button"
                      onClick={() => updateCheckoutQuantity(x.item.id, 1)}
                      aria-label={`Add one ${x.item.name}`}
                      disabled={x.quantity >= 50}
                      className="h-9 w-9 rounded-full bg-red-700 hover:bg-red-600 disabled:opacity-40 flex items-center justify-center text-white transition"
                    >
                      <Plus size={15} />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <div className="pt-4 border-t border-zinc-800 space-y-2 text-sm">
              <div className="flex justify-between text-zinc-400">
                <span>Food Subtotal</span>
                <span>{kes(subtotal)}</span>
              </div>
              <div className="pt-3 border-t border-zinc-800 flex justify-between font-bold text-xl text-white">
                <span>Total to pay</span>
                <span className="text-red-400">{kes(grandTotal)}</span>
              </div>
            </div>

          </aside>
        </div>
      )}

      {/* Customer Auth Modal */}
      <AuthModal
        isOpen={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        defaultTab={authDefaultTab}
        onSuccess={(user) => {
          applyCustomerSession(user);
        }}
      />

      {/* Edit Profile Modal */}
      {currentUser && !currentUser.isGuest && (
        <EditProfileModal
          isOpen={editProfileOpen}
          onClose={() => setEditProfileOpen(false)}
          currentUser={currentUser}
          onSuccess={(updated) => {
            applyCustomerSession({
              ...currentUser,
              ...updated
            });
          }}
        />
      )}
    </div>
  );
}

export default function CheckoutPage() {
  return (
    <>
      <SiteHeader />
      <main>
        <Suspense
          fallback={
            <div className="container-shell py-20 text-center text-zinc-500">
              <Loader2 size={24} className="animate-spin mx-auto mb-3" />
              Loading checkout...
            </div>
          }
        >
          <CheckoutContent />
        </Suspense>
      </main>
    </>
  );
}
