// Cancelling a QR order: the kitchen is told, and handed-over food cannot be cancelled unbilled.
// Local servers only; see README.md.
import { call, raw } from "./api.mjs";
const food = (await call("cashier", "queries", "listCatalogItems", { kind: "food" })).body;
const q = (await call("manager", "queries", "qrAdminTables")).body; const t = (Array.isArray(q) ? q : q.tables).find((x) => (x.table_no || x.label) === "T7");
const mk = async () => (await raw("/api/qr/orders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: t.qr_token, customer_name: "Cancel Test", items: [{ id: food[1].id, qty: 1 }] }) })).body.data;
// A: accepted, then cancelled at reception while kitchen has it queued
const a = await mk(); const tk = (await call("cashier", "kitchen", "acceptOrderToKitchen", { source: "qr", id: a.public_ref })).body;
const c = await call("cashier", "qrOrdersAdmin", "setQrOrderStatus", { ref: a.public_ref, status: "CANCELLED" });
const open = (await call("cook", "queries", "listKitchenTickets", { scope: "open" })).body.tickets.find((x) => x.id === tk.id);
console.log("A cancel status", c.status, "| kitchen still shows ticket:", !!open, open ? "status=" + open.status : "", "| guest sees", (await raw(`/api/qr/orders/${a.public_ref}`, { headers: { "x-guest-session": a.guest_session } })).body.data.status);
// B: kitchen has DONE (food handed over), reception cancels, then tries to bill
const b = await mk(); const tb = (await call("cashier", "kitchen", "acceptOrderToKitchen", { source: "qr", id: b.public_ref })).body;
await call("cook", "kitchen", "setKitchenTicketStatus", { id: tb.id, status: "DONE" });
const cb = await call("cashier", "qrOrdersAdmin", "setQrOrderStatus", { ref: b.public_ref, status: "CANCELLED" });
const pb = await call("cashier", "qrOrdersAdmin", "pushQrOrderToBill", { ref: b.public_ref });
const audit = (await call("admin", "queries", "auditLog", { limit: 50 })).body; const rows = audit.entries || audit.rows || audit;
console.log("B cancel after DONE:", cb.status, "| push to bill:", pb.status, pb.body.error?.message, "| audit entries mentioning cancel:", JSON.stringify(rows).match(/cancel/gi)?.length || 0);
