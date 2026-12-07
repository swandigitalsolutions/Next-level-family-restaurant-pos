/**
 * Dining-table management — Lambda port of
 * firebase/functions/src/callable/tablesAdmin.ts. admin/manager only. Create,
 * update, delete/archive (table.*) and qr.regenerate are audited.
 */
import * as crypto from "crypto";
import { randomUUID } from "crypto";
import { dispatch } from "../../lib/callable";
import { HttpError, assertManager } from "../../lib/authz";
import { toPositiveInt } from "../../lib/money";
import { writeAudit, auditInTx } from "../../lib/audit";
import { getPool, withTransaction } from "../../lib/db";

const qrToken = () => crypto.randomBytes(12).toString("base64url");

/** #15: printed on KOTs, tiles and QR cards, so short. */
function tableName(raw: unknown): string {
  const name = String(raw ?? "").trim();
  if (!name) throw new HttpError(422, "invalid-argument", "Table name or number is required");
  if (name.length > 16) throw new HttpError(422, "invalid-argument", "Table name must be 16 characters or fewer");
  return name;
}
/** #25: 0 used to be saved as 4. */
function seatCount(raw: unknown): number {
  const seats = toPositiveInt(raw, "seats");
  if (seats > 50) throw new HttpError(422, "invalid-argument", "Seats must be 1 to 50");
  return seats;
}

export const handler = dispatch({
  async createTable(body, event) {
    const caller = assertManager(event as any);
    const pool = await getPool();
    const tableNo = tableName(body?.table_no);
    const seats = seatCount(body?.seats ?? 4);
    const dup = await pool.query("SELECT 1 FROM restaurant_tables WHERE table_no=$1 AND NOT archived LIMIT 1", [tableNo]);
    if (dup.rowCount) throw new HttpError(409, "already-exists", `Could not add table: ${tableNo} already exists`);
    const id = "tbl_" + randomUUID();
    const token = qrToken();
    await pool.query(
      `INSERT INTO restaurant_tables (id, table_no, seats, status, qr_token, created_at, updated_at)
       VALUES ($1,$2,$3,'available',$4,now(),now())`,
      [id, tableNo, seats, token],
    );
    await writeAudit({ actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "table.create", entityType: "restaurant_table", entityId: id, details: { table_no: tableNo, seats } });
    return { id, table_no: tableNo, seats, status: "available", qr_token: token };
  },

  async updateTable(body, event) {
    const caller = assertManager(event as any);
    const pool = await getPool();
    const id = String(body?.id ?? "");
    if (!id) throw new HttpError(422, "invalid-argument", "id is required");
    const cur = await pool.query("SELECT * FROM restaurant_tables WHERE id=$1 AND NOT archived", [id]);
    if (!cur.rowCount) throw new HttpError(404, "not-found", "Table not found");
    const c = cur.rows[0];
    const tableNo = body?.table_no != null ? tableName(body.table_no) : c.table_no;
    const seats = seatCount(body?.seats ?? c.seats);
    if (tableNo !== c.table_no) {
      const dup = await pool.query("SELECT 1 FROM restaurant_tables WHERE table_no=$1 AND NOT archived LIMIT 1", [tableNo]);
      if (dup.rowCount) throw new HttpError(409, "already-exists", "A table with this name already exists");
    }
    await pool.query("UPDATE restaurant_tables SET table_no=$2, seats=$3, updated_at=now() WHERE id=$1", [id, tableNo, seats]);
    await writeAudit({ actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "table.update", entityType: "restaurant_table", entityId: id, details: { table_no: { from: c.table_no, to: tableNo }, seats: { from: c.seats, to: seats } } });
    return { id, table_no: tableNo, seats };
  },

  async regenerateQrToken(body, event) {
    const caller = assertManager(event as any);
    const pool = await getPool();
    const id = String(body?.id ?? "");
    if (!id) throw new HttpError(422, "invalid-argument", "id is required");
    const cur = await pool.query("SELECT table_no FROM restaurant_tables WHERE id=$1 AND NOT archived", [id]);
    if (!cur.rowCount) throw new HttpError(404, "not-found", "Table not found");
    const newToken = qrToken();
    await pool.query("UPDATE restaurant_tables SET qr_token=$2, updated_at=now() WHERE id=$1", [id, newToken]);
    await writeAudit({ actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "qr.regenerate", entityType: "restaurant_table", entityId: id, details: { table_no: cur.rows[0].table_no } });
    return { id, qr_token: newToken };
  },

  /** Delete table. Never used (no session, bill or QR order): deleted. Used:
   * archived (migration 016) - hidden from the tills, the waiter tablet and
   * the QR menu, its history kept. Refused while it has an open bill or a
   * pending order. The row lock queues it behind a till opening the table. */
  async deleteTable(body, event) {
    const caller = assertManager(event as any);
    const id = String(body?.id ?? "");
    if (!id) throw new HttpError(422, "invalid-argument", "id is required");
    return withTransaction(async (client) => {
      const t = (await client.query("SELECT table_no FROM restaurant_tables WHERE id=$1 AND NOT archived FOR UPDATE", [id])).rows[0];
      if (!t) throw new HttpError(404, "not-found", "Table not found");
      const use = (await client.query(
        `SELECT EXISTS (SELECT 1 FROM table_sessions WHERE table_id=$1 AND status='open')
             OR EXISTS (SELECT 1 FROM qr_orders WHERE table_id=$1 AND status IN ('NEW','ACCEPTED','PREPARING','READY') AND NOT pushed_to_bill) AS busy,
                EXISTS (SELECT 1 FROM table_sessions WHERE table_id=$1)
             OR EXISTS (SELECT 1 FROM bills WHERE table_id=$1)
             OR EXISTS (SELECT 1 FROM qr_orders WHERE table_id=$1) AS used`,
        [id],
      )).rows[0];
      if (use.busy) throw new HttpError(409, "failed-precondition", `Table ${t.table_no} has an open bill or a pending order. Settle, release or reject it first.`);
      if (use.used) await client.query("UPDATE restaurant_tables SET archived=true, updated_at=now() WHERE id=$1", [id]);
      else await client.query("DELETE FROM restaurant_tables WHERE id=$1", [id]);
      await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: use.used ? "table.archive" : "table.delete", entityType: "restaurant_table", entityId: id, details: { table_no: t.table_no } });
      return { id, table_no: t.table_no, archived: use.used as boolean };
    }, { isolation: "READ COMMITTED" });
  },
});
