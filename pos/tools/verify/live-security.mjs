// Live checks of sign-in protection and QR guest privacy. Local servers only; see README.md.
import { login, raw, call, BASE } from "./api.mjs";
import { passwordFor } from "./config.mjs";
const out = [];
const log = (ok, name, ev) => { out.push({ status: ok ? "PASS" : "FAIL", name, evidence: ev }); console.log(ok ? "PASS" : "FAIL", name, "—", ev); };
// 1. the reported bug
const six = []; for (let i = 1; i <= 6; i++) six.push((await login("cashier", "wrong-guess-" + i)).status);
const cashierAgain = (await login("cashier", passwordFor("cashier"))).status;
const owner = (await login("owner", passwordFor("owner"))).status;
log(six.every((s) => s === 401) && cashierAgain === 429 && owner === 200, "6 wrong cashier passwords lock the cashier only; owner on the same address signs in", `cashier ${six.join(",")} then ${cashierAgain}; owner ${owner}`);
// 2. enumeration on the live server
const a = await login("no_such_person", "x1"); const b = await login("manager", "x1");
log(a.status === b.status && JSON.stringify(a.body) === JSON.stringify(b.body), "unknown user and wrong password are indistinguishable", `${a.status} "${a.body.error.message}"`);
// 3. QR privacy, live
const food = (await call("admin", "queries", "listCatalogItems", { kind: "food" })).body.filter((i) => i.status === "active");
const q = (await call("manager", "queries", "qrAdminTables")).body; const t = (Array.isArray(q) ? q : q.tables).find((x) => x.table_no === "T8");
const place = async (name, session) => (await raw("/api/qr/orders", { method: "POST", headers: { "content-type": "application/json", ...(session ? { "x-guest-session": session } : {}) }, body: JSON.stringify({ token: t.qr_token, customer_name: name, note: name + " note", items: [{ id: food[2].id, qty: 1 }] }) })).body.data;
const first = await place("Earlier Party"); const later = await place("Later Party");
const noSession = await raw(`/api/qr/tables/${t.qr_token}/orders`);
const laterView = await raw(`/api/qr/tables/${t.qr_token}/orders`, { headers: { "x-guest-session": later.guest_session } });
const names = laterView.body.data.orders.map((o) => o.customer_name);
log(noSession.status === 401 && names.length === 1 && names[0] === "Later Party" && !JSON.stringify(laterView.body).includes("Earlier"), "table QR code alone lists nothing; a later party sees only its own order", `no session ${noSession.status}; later party sees [${names}]`);
const steal = await raw(`/api/qr/orders/${first.public_ref}`, { headers: { "x-guest-session": later.guest_session } });
const own = await raw(`/api/qr/orders/${first.public_ref}`, { headers: { "x-guest-session": first.guest_session } });
log(steal.status === 404 && own.status === 200, "another party's order ref answers 404; the owner's session reads it", `other ${steal.status}, own ${own.status}`);
log(first.guest_session && /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$/.test(first.guest_session), "guest session format: 192-bit nonce + HMAC", first.guest_session.length + " chars");
import { writeFileSync } from "fs";
if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify(out, null, 2));
if (out.some((r) => r.status !== "PASS")) process.exitCode = 1;
