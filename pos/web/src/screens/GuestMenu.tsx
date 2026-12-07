/**
 * The guest-facing menu, reached by scanning the QR code on a table.
 *
 * The only screen in the system a member of the public ever sees, on their own
 * phone, with no login — so it carries the brand fully and has to survive a
 * weak mobile connection. There is no payment here: QR orders are settled at
 * the table by staff.
 *
 * It talks to the public /api/qr/* routes directly rather than through the
 * authenticated client, because the guest has no session and never gets one.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useMenuSync } from "../lib/useTableSync";
import { Link, useParams } from "react-router-dom";
import { money } from "../lib/format";
import { Button, EmptyState, Field, Input, Sheet, Spinner, NumberStepper } from "../components/ui";
import { DishPhoto } from "../components/DishPhoto";
import { previewBills } from "../lib/billMath";
import "./GuestMenu.css";
import { newOrderKey } from "../lib/guestOrderKey";

interface MenuItem {
  id: string;
  kind: "food" | "alcohol";
  name: string;
  price: number;
  tax_rate: number;
  brand: string | null;
  bottle_size: string | null;
  image_url: string | null;
  available: boolean;
}
interface MenuPayload {
  restaurant: string;
  table: { id: string; label: string; token: string };
  categories: Array<{ category: string; items: MenuItem[] }>;
}
interface PlacedOrder {
  public_ref: string;
  order_no: string;
  status: string;
  grand_total: number;
}

/* The guest session the server issues with the first order (backend
   lib/guestSession): reading an order needs it, so only this phone can follow
   its own orders. Kept per table, so a second order joins the first. Storage
   can be missing (private mode) — then it lives for this page only. */
const SESSION_KEY = (token: string) => `nlfr.qr.session.${token}`;
function loadGuestSession(token: string): string | null {
  try {
    return localStorage.getItem(SESSION_KEY(token));
  } catch {
    return null;
  }
}
function saveGuestSession(token: string, value: string): void {
  try {
    localStorage.setItem(SESSION_KEY(token), value);
  } catch {
    /* private mode: the in-memory copy is enough to follow this order */
  }
}

/* The retry key for the order being placed (backend qrApi, migration 011).
   Kept until the server confirms an order, so tapping again after a lost
   reply - even after reloading the page - returns the order already placed
   instead of sending the kitchen a second one. It is kept even if the guest
   changes the cart meanwhile: if the earlier attempt did arrive, the server
   answers with THAT order rather than quietly placing a second; if it did
   not, the changed cart is placed under the key. Only after a confirmed order
   does the next one get a new key. Ignored after two hours. */
const PENDING_KEY = (token: string) => `nlfr.qr.pending.${token}`;
const PENDING_TTL_MS = 2 * 60 * 60 * 1000;
function orderKeyFor(token: string): string {
  try {
    const p = JSON.parse(localStorage.getItem(PENDING_KEY(token)) || "null");
    if (p && typeof p.ref === "string" && Date.now() - Number(p.at) < PENDING_TTL_MS) return p.ref;
  } catch {
    /* unreadable or blocked: start afresh */
  }
  const ref = newOrderKey();
  try {
    localStorage.setItem(PENDING_KEY(token), JSON.stringify({ ref, at: Date.now() }));
  } catch {
    /* private mode: the key still covers retries on this page */
  }
  return ref;
}
function clearOrderKey(token: string): void {
  try {
    localStorage.removeItem(PENDING_KEY(token));
  } catch {
    /* nothing stored */
  }
}

const STEPS = ["NEW", "ACCEPTED", "PREPARING", "READY", "SERVED"];
const STEP_LABEL: Record<string, string> = {
  NEW: "Received",
  ACCEPTED: "Accepted",
  PREPARING: "Cooking",
  READY: "Ready",
  SERVED: "Served",
};
/* #32: the line under the steps follows the stage. */
const STEP_HINT: Record<string, string> = {
  NEW: "The restaurant has your order and will confirm it shortly.",
  ACCEPTED: "Accepted and sent to the kitchen.",
  PREPARING: "The kitchen is cooking your order.",
  READY: "Your order is ready and on its way to your table.",
  SERVED: "Served, enjoy your meal! Wave to a server if you need anything.",
};

export function GuestMenuScreen() {
  const { token = "" } = useParams();
  const [menu, setMenu] = useState<MenuPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cart, setCart] = useState<Record<string, number>>({});
  const [cartOpen, setCartOpen] = useState(false);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [note, setNote] = useState("");
  const [placing, setPlacing] = useState(false);
  const [placeError, setPlaceError] = useState<string | null>(null);
  const [placed, setPlaced] = useState<PlacedOrder | null>(null);
  const [activeCategory, setActiveCategory] = useState<string>("");
  const [search, setSearch] = useState("");
  const [guestSession, setGuestSession] = useState<string | null>(() => loadGuestSession(token));

  // #41: refetched when the menu changes (on focus, and every minute: a guest has no live socket).
  const [refresh, setRefresh] = useState(0);
  useMenuSync(useCallback(() => setRefresh((n) => n + 1), []));
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/qr/menu/${encodeURIComponent(token)}`)
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        // The server's own words (e.g. a deleted table: "no longer in use").
        if (!res.ok) throw new Error((typeof body?.error === "string" ? body.error : body?.error?.message) ?? body?.message ?? "This table code is not valid.");
        return body?.data ?? body;
      })
      .then((data: MenuPayload) => {
        if (cancelled) return;
        setMenu(data);
        setActiveCategory((c) => c || (data.categories[0]?.category ?? ""));
      })
      // A failed refresh keeps the menu on screen; only the first load shows the error.
      .catch((err) => !cancelled && !refresh && setLoadError(err instanceof Error ? err.message : "Could not load the menu."));
    return () => {
      cancelled = true;
    };
  }, [token, refresh]);

  /* The one public page. The shell's title and description are the staff
     app's ("Next Level POS", "Point of sale for…"), which is what a guest saw
     in their browser tab and in a shared link preview. The page is reached by
     a per-table secret, so it is also kept out of search indexes. */
  useEffect(() => {
    const prevTitle = document.title;
    const desc = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    const prevDesc = desc?.content;
    const robots = document.createElement("meta");
    robots.name = "robots";
    robots.content = "noindex, nofollow";
    document.head.appendChild(robots);
    return () => {
      document.title = prevTitle;
      if (desc && prevDesc !== undefined) desc.content = prevDesc;
      robots.remove();
    };
  }, []);
  useEffect(() => {
    const name = menu?.restaurant || "Next Level Family Restaurant";
    document.title = menu ? `Menu · Table ${menu.table.label} · ${name}` : `Menu · ${name}`;
    const desc = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (desc) desc.content = `Order from your table at ${name}. You pay at the table when you are finished.`;
  }, [menu]);

  const allItems = useMemo(() => (menu?.categories ?? []).flatMap((c) => c.items), [menu]);
  /* Search by dish name across every category; only sections with a match stay. */
  const groups = useMemo(() => {
    const q = search.trim().toLowerCase();
    const all = menu?.categories ?? [];
    if (!q) return all;
    return all.map((c) => ({ ...c, items: c.items.filter((i) => i.name.toLowerCase().includes(q)) })).filter((c) => c.items.length > 0);
  }, [menu, search]);
  const lines = useMemo(
    () =>
      Object.entries(cart)
        .map(([id, qty]) => ({ item: allItems.find((i) => i.id === id), qty }))
        .filter((l): l is { item: MenuItem; qty: number } => !!l.item && l.qty > 0),
    [cart, allItems],
  );
  /* T-12: what the guest is told is what the server stores. Only alcohol is
     taxed, per line, rounded half-up — the same helper the tills use
     (lib/billMath, mirroring the server's lib/money). QR orders carry no discount. */
  const bills = previewBills(
    lines.map((l) => ({ kind: l.item.kind, lineTotal: l.item.price * l.qty, taxRate: l.item.kind === "alcohol" ? l.item.tax_rate : 0 })),
    0,
  );
  const subtotal = bills.reduce((a, b) => a + b.subtotal, 0);
  const tax = bills.reduce((a, b) => a + b.tax, 0);
  // Not the bills' rounded totals: a QR order is stored unrounded; its table bill is rounded when settled.
  const total = Math.round((subtotal + tax) * 100) / 100;
  const count = lines.reduce((a, l) => a + l.qty, 0);

  const setQty = useCallback((id: string, qty: number) => {
    setCart((prev) => {
      const next = { ...prev };
      if (qty <= 0) delete next[id];
      else next[id] = qty;
      return next;
    });
  }, []);

  async function place() {
    setPlacing(true);
    setPlaceError(null);
    const items = lines.map((l) => ({ id: l.item.id, kind: l.item.kind, qty: l.qty }));
    const clientRef = orderKeyFor(token);
    try {
      const res = await fetch("/api/qr/orders", {
        method: "POST",
        headers: { "content-type": "application/json", ...(guestSession ? { "x-guest-session": guestSession } : {}) },
        body: JSON.stringify({
          token,
          customer_name: name.trim(),
          customer_phone: phone.trim(),
          note: note.trim(),
          items,
          client_ref: clientRef,
        }),
      });
      const body = await res.json().catch(() => null);
      if (res.status === 409 && body?.data?.already_placed) {
        // The earlier attempt arrived; show that order, keep the cart, say so.
        clearOrderKey(token);
        if (typeof body.data.guest_session === "string") {
          setGuestSession(body.data.guest_session);
          saveGuestSession(token, body.data.guest_session);
        }
        setPlaced(body.data);
        setCartOpen(false);
        setPlaceError(`${body.error} Order ${body.data.order_no} is with the restaurant; add anything extra as a new order.`);
        return;
      }
      if (!res.ok) throw new Error((typeof body?.error === "string" ? body.error : body?.error?.message) ?? body?.message ?? "Could not place the order.");
      const data = body?.data ?? body;
      clearOrderKey(token); // placed; the next order is a new one
      if (typeof data?.guest_session === "string") {
        setGuestSession(data.guest_session);
        saveGuestSession(token, data.guest_session);
      }
      setPlaced(data);
      setCart({});
      setCartOpen(false);
    } catch (err) {
      setPlaceError(err instanceof Error ? err.message : "Could not place the order.");
    } finally {
      setPlacing(false);
    }
  }

  // Poll the order's status while the guest watches it.
  useEffect(() => {
    if (!placed || !guestSession) return;
    const id = setInterval(async () => {
      try {
        const res = await fetch(`/api/qr/orders/${encodeURIComponent(placed.public_ref)}`, {
          headers: { "x-guest-session": guestSession },
        });
        const body = await res.json().catch(() => null);
        const next = body?.data ?? body;
        if (res.ok && next?.status) setPlaced((p) => (p ? { ...p, status: next.status } : p));
      } catch {
        /* the guest's phone dropped signal — try again on the next tick */
      }
    }, 5000);
    return () => clearInterval(id);
  }, [placed, guestSession]);

  if (loadError) {
    return (
      <div className="guest">
        <EmptyState icon="🙏" title={loadError} hint="Please ask a member of staff for help." />
      </div>
    );
  }
  if (!menu) return <Spinner label="Loading the menu" />;

  if (placed) {
    const stepIndex = STEPS.indexOf(placed.status);
    return (
      <div className="guest">
        <GuestHeader restaurant={menu.restaurant} table={menu.table.label} />
        <div className="guest-placed">
          <span className="guest-placed-tick" aria-hidden="true">
            ✓
          </span>
          <h2>Order placed</h2>
          <p className="guest-placed-no">{placed.order_no}</p>
          {placeError && <p className="guest-error" role="alert">{placeError}</p>}
          <ol className="guest-steps">
            {STEPS.map((step, i) => (
              <li key={step} className={i <= stepIndex ? "is-done" : ""}>
                <span aria-hidden="true" />
                {STEP_LABEL[step]}
              </li>
            ))}
          </ol>
          {placed.status === "CANCELLED" ? (
            <p className="guest-cancelled">This order was cancelled. Please speak to a member of staff.</p>
          ) : placed.status === "REJECTED" ? (
            <p className="guest-cancelled">Sorry, the restaurant could not take this order. Please speak to a member of staff.</p>
          ) : (
            <p className="guest-hint">{STEP_HINT[placed.status] ?? STEP_HINT.NEW}</p>
          )}
          <Button onClick={() => { setPlaced(null); setPlaceError(null); }}>Order something else</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="guest">
      <GuestHeader restaurant={menu.restaurant} table={menu.table.label} />

      <div className="guest-bar">
        <div className="guest-search" role="search">
          <input
            type="search"
            className="ui-input"
            aria-label="Search dishes"
            placeholder="Search dishes"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            enterKeyHint="search"
            autoComplete="off"
          />
          {search && (
            <button type="button" className="guest-search-clear" aria-label="Clear search" onClick={() => setSearch("")}>
              ×
            </button>
          )}
        </div>
        {!search.trim() && (
          <nav className="guest-cats" aria-label="Menu sections">
            {menu.categories.map((c) => (
              <button
                key={c.category}
                type="button"
                className={activeCategory === c.category ? "is-active" : ""}
                onClick={() => {
                  setActiveCategory(c.category);
                  document.getElementById(`cat-${c.category}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
                }}
              >
                {c.category}
              </button>
            ))}
          </nav>
        )}
      </div>

      {search.trim() && groups.length === 0 && (
        <p className="guest-nomatch" role="status">
          <strong>No dishes match</strong> <span>“{search.trim()}”</span>
        </p>
      )}
      {groups.map((group) => (
        <section key={group.category} id={`cat-${group.category}`} className="guest-group">
          <h2>{group.category}</h2>
          <ul className="guest-items">
            {group.items.map((item) => (
              <li key={item.id} className={item.available ? "" : "is-out"}>
                {item.image_url && <DishPhoto src={item.image_url} width={62} height={62} />}
                <div className="guest-item-text">
                  <strong>
                    {/* No veg mark on food. The catalog does not record whether a
                        dish is vegetarian, and this drew the green "veg" square
                        on every food item — Tandoori Chicken included — which a
                        vegetarian guest reads as a promise. Bring it back only
                        once the menu carries a real veg flag. */}
                    {item.kind === "alcohol" && <span className="guest-dot is-bar" aria-hidden="true" />}
                    {item.name}
                  </strong>
                  {(item.brand || item.bottle_size) && (
                    <span className="guest-item-sub">{[item.brand, item.bottle_size].filter(Boolean).join(" · ")}</span>
                  )}
                  <span className="guest-item-price num">{money(item.price)}</span>
                </div>
                {item.available ? (
                  cart[item.id] ? (
                    <NumberStepper value={cart[item.id]} onChange={(q) => setQty(item.id, q)} ariaLabel={`Quantity of ${item.name}`} />
                  ) : (
                    <Button variant="primary" onClick={() => setQty(item.id, 1)}>
                      Add
                    </Button>
                  )
                ) : (
                  <span className="guest-out">Sold out</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}

      {/* Some photos are CC BY / CC BY-SA, which require visible credit. */}
      <Link to="/credits" className="guest-credits-link">
        Photo credits
      </Link>

      {count > 0 && (
        <button type="button" className="guest-fab" onClick={() => setCartOpen(true)}>
          <span className="num">{count}</span> View order
          <strong className="num">{money(total)}</strong>
        </button>
      )}

      <Sheet
        open={cartOpen}
        onClose={() => setCartOpen(false)}
        title="Your order"
        subtitle={`Table ${menu.table.label}`}
        footer={
          <>
            <Button onClick={() => setCartOpen(false)}>Add more</Button>
            <Button variant="primary" onClick={place} disabled={placing || lines.length === 0}>
              {placing ? "Sending…" : `Place order · ${money(total)}`}
            </Button>
          </>
        }
      >
        <ul className="guest-cart">
          {lines.map((l) => (
            <li key={l.item.id}>
              <span>{l.item.name}</span>
              <NumberStepper value={l.qty} onChange={(q) => setQty(l.item.id, q)} ariaLabel={`Quantity of ${l.item.name}`} />
              <strong className="num">{money(l.item.price * l.qty)}</strong>
            </li>
          ))}
        </ul>

        <dl className="guest-totals" role="list" aria-label="Order total">
          <div role="listitem">
            <dt>Subtotal</dt>
            <dd className="num">{money(subtotal)}</dd>
          </div>
          {tax > 0 && (
            <div role="listitem">
              <dt>Tax on alcohol</dt>
              <dd className="num">{money(tax)}</dd>
            </div>
          )}
          <div role="listitem" className="is-total">
            <dt>Total</dt>
            <dd className="num">{money(total)}</dd>
          </div>
        </dl>

        <Field label="Your name">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Phone (optional)">
          <Input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" />
        </Field>
        <Field label="Anything for the kitchen?" hint="Less spicy, no onion, and so on.">
          <Input value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>

        {placeError && <p className="guest-error">{placeError}</p>}

        <p className="guest-paylater">You pay at the table when you are finished — nothing is charged now.</p>
      </Sheet>
    </div>
  );
}

function GuestHeader({ restaurant, table }: { restaurant: string; table: string }) {
  return (
    <header className="guest-head">
      <div className="guest-rule" aria-hidden="true" />
      <h1>{restaurant}</h1>
      <p>Table {table}</p>
    </header>
  );
}
