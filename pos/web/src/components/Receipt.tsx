/**
 * The printed bill.
 *
 * This is a port of the receipt the Flask POS printed (frontend/js/billing.js
 * `printReceipt`), which the React rewrite dropped. Staff hand this to the
 * customer, so the layout is the deliverable — not an afterthought.
 *
 * Sized for an 80mm thermal roll, which is what the counter printer takes.
 * Everything is black on white regardless of the app theme: thermal paper has
 * no dark mode, and a receipt rendered in dark-theme colours prints as a solid
 * black rectangle.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { splitGst } from "../lib/billMath";
import "./Receipt.css";

export type ReceiptLine = {
  item_name: string;
  qty: number;
  /** The rate, printed as "qty × rate". */
  price: number;
  line_total: number;
};

export type ReceiptData = {
  bill_no: string;
  created_at: string;
  type?: string;
  customer_name?: string;
  customer_phone?: string;
  payment_method?: string;
  items: ReceiptLine[];
  subtotal: number;
  tax: number;
  discount: number;
  /** Rounds the payable to whole rupees; printed as "Round off" when not 0. */
  round_off?: number;
  grand_total: number;
  /** AC Hall and Packing charges on a food bill; each printed only when not 0. */
  ac_charge?: number;
  packing_charge?: number;
  /** The table a settled bill came from, and who billed it. */
  table_no?: string | null;
  cashier?: string | null;
  /** GST rate of a food or cafe bill; its tax prints as CGST + SGST halves. */
  gst_rate?: number;
  /** Printed again from Bill history — marked so it cannot pass as a second sale. */
  reprint?: boolean;
  /** Cancelled after settling. A reprint of it must never look like a valid bill. */
  cancelled?: { reason?: string | null } | null;
};

/* Guarded, unlike the callers suggest it needs to be: this runs at the moment
   the cashier prints, and `undefined.toLocaleString()` would throw inside
   render and white-screen the till with a customer waiting. A dash on the
   paper is recoverable; a dead till at the counter is not. */
const money = (n: number) =>
  Number.isFinite(n)
    ? n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : "—";

/** "-" is how the API spells "not given"; never print it at a customer. */
const real = (v: string | undefined) => (v && v !== "-" ? v : "");

/** The restaurant's GSTIN and FSSAI licence; a build can override them with
 *  VITE_RESTAURANT_GSTIN / VITE_RESTAURANT_FSSAI. */
const GSTIN = import.meta.env.VITE_RESTAURANT_GSTIN || "29DAJPM7356F1Z8";
const FSSAI = import.meta.env.VITE_RESTAURANT_FSSAI || "21226012000778";

export function Receipt({ data, gstin = GSTIN }: { data: ReceiptData; gstin?: string }) {
  const customer = real(data.customer_name);
  const phone = real(data.customer_phone);
  const gst = splitGst(data.tax);
  const roundOff = data.round_off ?? 0;

  return (
    <div className="receipt" aria-hidden="true">
      <header className="receipt-head">
        <img className="receipt-logo" src="/brand/logo-badge.png" alt="" />
        <strong className="receipt-name">NEXT LEVEL FAMILY RESTAURANT</strong>
        {gstin && <span className="receipt-small">GSTIN: {gstin}</span>}
        <span className="receipt-small">FSSAI Lic. No: {FSSAI}</span>
        <span className="receipt-kind">{data.payment_method === "OWNER" ? "OWNER'S ACCOUNT — NOT CHARGED" : "TAX INVOICE"}</span>
        {data.reprint && !data.cancelled && <span className="receipt-mark">DUPLICATE</span>}
      </header>

      {data.cancelled && (
        <div className="receipt-cancelled">
          <strong>CANCELLED — NOT A VALID BILL</strong>
          {data.cancelled.reason && <span>Reason: {data.cancelled.reason}</span>}
        </div>
      )}

      <div className="receipt-meta">
        <div className="receipt-no">Bill No: {data.bill_no}</div>
        <div>Date: {data.created_at}</div>
        {data.table_no && <div>Table: {data.table_no}</div>}
        {data.cashier && <div>Cashier: {data.cashier}</div>}
        {customer && <div>Customer: {customer}</div>}
        {phone && <div>Phone: {phone}</div>}
      </div>

      <div className="receipt-items">
        {data.items.map((line, i) => (
          <div className="receipt-line" key={`${line.item_name}-${i}`}>
            <div className="receipt-item">{line.item_name}</div>
            <div className="receipt-row">
              <span className="receipt-qty">{line.qty} × {money(line.price)}</span>
              <span className="num">{money(line.line_total)}</span>
            </div>
          </div>
        ))}
      </div>

      <div className="receipt-totals">
        <div className="receipt-row">
          <span>Subtotal</span>
          <span className="num">{money(data.subtotal)}</span>
        </div>
        {/* Discount before tax: GST is charged on the discounted value. */}
        {data.discount > 0 && (
          <div className="receipt-row">
            <span>Discount</span>
            <span className="num">-{money(data.discount)}</span>
          </div>
        )}
        {(data.ac_charge ?? 0) > 0 && (
          <div className="receipt-row">
            <span>AC Hall Charges</span>
            <span className="num">{money(data.ac_charge!)}</span>
          </div>
        )}
        {(data.packing_charge ?? 0) > 0 && (
          <div className="receipt-row">
            <span>Packing Charges</span>
            <span className="num">{money(data.packing_charge!)}</span>
          </div>
        )}
        {/* A food or cafe bill with GST prints the CGST and SGST halves; a bar
            bill prints its tax as one line. No tax, no line. */}
        {data.tax > 0 &&
          (data.gst_rate ? (
            <>
              <div className="receipt-row">
                <span>CGST @{data.gst_rate / 2}%</span>
                <span className="num">{money(gst.cgst)}</span>
              </div>
              <div className="receipt-row">
                <span>SGST @{data.gst_rate / 2}%</span>
                <span className="num">{money(gst.sgst)}</span>
              </div>
            </>
          ) : (
            <div className="receipt-row">
              <span>Tax</span>
              <span className="num">{money(data.tax)}</span>
            </div>
          ))}
        {roundOff !== 0 && (
          <div className="receipt-row">
            <span>Round off</span>
            <span className="num">{roundOff > 0 ? "+" : "-"}{money(Math.abs(roundOff))}</span>
          </div>
        )}
        <div className="receipt-row receipt-grand">
          <span>GRAND TOTAL</span>
          <span className="num">{money(data.grand_total)}</span>
        </div>
        {/* #76: given on the owner's account — the value is on the bill, nothing was charged. */}
        {data.payment_method === "OWNER" ? (
          <div className="receipt-nc">OWNER&apos;S ACCOUNT — NOT CHARGED</div>
        ) : data.payment_method && (
          <div className="receipt-row">
            <span>Paid by</span>
            <span>{data.payment_method}</span>
          </div>
        )}
      </div>

      <footer className="receipt-foot">
        <div>SAC 996331</div>
        <div>Thank you, visit again!</div>
      </footer>
    </div>
  );
}

/**
 * Print one or more receipts.
 *
 * Mounts them into a dedicated node and lets the print stylesheet hide the
 * rest of the app, so what reaches the paper is the receipt alone rather than
 * a screenshot of the till with its navigation.
 *
 * A settled table can produce two bills (food and alcohol settle separately),
 * so this takes a list and prints them one per page.
 */
export function PrintArea({ receipts, gstin = GSTIN, children }: { receipts: ReceiptData[]; gstin?: string; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pageCss, setPageCss] = useState("");

  /* One page per receipt, exactly as long as that receipt.
     `@page { size: 80mm auto }` is not valid CSS — `size` cannot mix a length
     with `auto` — so Chrome dropped it and printed on the driver's default
     paper: Letter in the PDF preview, and 80×297mm on most thermal drivers,
     which feeds ~20cm of blank roll after every short bill. Measured here,
     before the caller's window.print() (two frames later), and applied as a
     named page per receipt. */
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const pxPerMm = 96 / 25.4;
    const rules = [...root.querySelectorAll<HTMLElement>(".receipt")].map((el, i) => {
      const heightMm = Math.ceil(el.getBoundingClientRect().height / pxPerMm) + 2 * PAGE_MARGIN_MM + 2;
      el.style.setProperty("page", `receipt-${i}`);
      return `@page receipt-${i} { size: 80mm ${heightMm}mm; margin: ${PAGE_MARGIN_MM}mm; }`;
    });
    setPageCss(rules.join("\n"));
  }, [receipts, gstin, children]);

  if (receipts.length === 0 && !children) return null;

  /* Portalled to <body> so the print stylesheet can hide every sibling with
     `body > *:not(.print-area)`. Left inside #root it would be hidden along
     with the app it is nested in. */
  return createPortal(
    <div className="print-area" ref={ref}>
      <style>{`@media print {\n${pageCss}\n}`}</style>
      {receipts.map((r, i) => (
        <Receipt key={`${r.bill_no}-${i}`} data={r} gstin={gstin} />
      ))}
      {/* Another 80mm slip (the day-end report): an element with class "receipt" gets its own page too. */}
      {children}
    </div>,
    document.body,
  );
}

/** Matches the printer's own unprintable edge on an 80mm roll. */
const PAGE_MARGIN_MM = 3;
