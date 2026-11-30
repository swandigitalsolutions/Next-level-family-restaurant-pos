/**
 * GET /api/reports/export — Lambda port of
 * firebase/functions/src/http/exportReport.ts. Auth: `Authorization: Bearer
 * <Cognito ID token>` with an admin|manager role claim, verified directly
 * here (this route is NOT behind the API Gateway Cognito authorizer in
 * api-stack.ts because it needs to render its own CSV error body instead of
 * the authorizer's generic 401 JSON — matches the Firebase version's own
 * inline `verifyIdToken` call). Streams text/csv with the exact original
 * column set. Audited as report.export.
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { getPool } from "../../lib/db";
import { writeAudit } from "../../lib/audit";
import { normalizeRole, EXPORT_MAX_ROWS } from "../../lib/config";
import { csvCell, localStamp } from "../../lib/csvExport";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// csvCell / localStamp are shared with the self-hosted streamed export (lib/csvExport).

let verifier: ReturnType<typeof CognitoJwtVerifier.create> | undefined;
function getVerifier() {
  return (verifier ??= CognitoJwtVerifier.create({ userPoolId: process.env.COGNITO_USER_POOL_ID!, tokenUse: "id", clientId: process.env.COGNITO_CLIENT_ID! }));
}

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  const json = (status: number, body: unknown) => ({ statusCode: status, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  /* Two deployments, two ways the caller arrives.
   *
   * Self-hosted: server/index.ts has already authenticated the request and put
   * the caller into the synthesised authorizer claims, exactly as every other
   * handler reads them. Use those.
   *
   * AWS: this one route sits OUTSIDE the API Gateway Cognito authorizer (so it
   * can return a CSV-shaped error rather than the authorizer's generic 401),
   * so there are no claims on the event and the token is verified inline here.
   *
   * Only checking Cognito is what broke CSV export on the self-hosted server:
   * a local JWT can never satisfy a Cognito verifier, so the route answered 401
   * to a perfectly valid admin session. */
  let claims: any = (event as any).requestContext?.authorizer?.jwt?.claims;

  if (!claims) {
    const m = String(event.headers?.authorization || "").match(/^Bearer (.+)$/i);
    if (!m) return json(401, { success: false, error: "Unauthorized. Please log in." });
    try {
      claims = await getVerifier().verify(m[1]);
    } catch {
      return json(401, { success: false, error: "Unauthorized. Please log in." });
    }
  }

  const role = normalizeRole(claims["custom:role"]);
  if (!["admin", "manager"].includes(role)) return json(403, { success: false, error: "You do not have permission to perform this action." });

  const qs = event.queryStringParameters || {};
  const type = String(qs.type || "all").toLowerCase();
  const from = String(qs.from || "");
  const to = String(qs.to || "");
  // The cafe is its own till with its own bill series; its accountant needs it on its own too.
  if (!["food", "alcohol", "cafe", "all"].includes(type)) return json(400, { success: false, error: "type must be food, alcohol, cafe or all" });
  if (from && !DATE_RE.test(from)) return json(400, { success: false, error: "from must be YYYY-MM-DD" });
  if (to && !DATE_RE.test(to)) return json(400, { success: false, error: "to must be YYYY-MM-DD" });

  const pool = await getPool();
  const where: string[] = []; const params: unknown[] = [];
  if (type !== "all") { params.push(type.toUpperCase()); where.push(`type = $${params.length}`); }
  if (from) { params.push(from); where.push(`date_key >= $${params.length}`); }
  if (to) { params.push(to); where.push(`date_key <= $${params.length}`); }
  // Bounded on purpose: the whole CSV is assembled in memory and API Gateway
  // hard-caps a Lambda response at 6MB, so an unbounded "export everything"
  // eventually fails with an opaque platform error. Fetching one row beyond
  // the limit is how we tell "exactly at the limit" from "too many".
  params.push(EXPORT_MAX_ROWS + 1);
  /* Cancelled bills are EXPORTED, not filtered out, with the cancellation in
     its own columns. An accountant reconciling this against the bill-number
     series needs to see why BILL-000123 is missing from the takings; a
     silently shorter file looks like data loss. Anything summing the
     "Grand Total" column must skip rows marked Cancelled. */
  const sql = `SELECT b.*, v.reason AS void_reason, v.voided_at, v.voided_by_username
     FROM bills b LEFT JOIN bill_voids v ON v.bill_id = b.id
     ${where.length ? "WHERE " + where.join(" AND ").replace(/\b(type|date_key)\b/g, "b.$1") : ""}
     ORDER BY b.date_key, b.created_at LIMIT $${params.length}`;
  const rows = (await pool.query(sql, params)).rows;
  if (rows.length > EXPORT_MAX_ROWS) {
    return json(413, {
      success: false,
      error: `That range covers more than ${EXPORT_MAX_ROWS} bills. Please export a shorter date range.`,
    });
  }

  const header = ["Type", "Bill No", "Date", "Customer", "Phone", "Subtotal", "Discount", "Tax", "Grand Total", "Payment Method", "Status", "Cancelled", "Cancelled By", "Cancel Reason"];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push([r.type, r.bill_no, localStamp(new Date(r.created_at)), r.customer_name, r.customer_phone, r.subtotal, r.discount, r.tax, r.grand_total, r.payment_method, r.status,
      r.voided_at ? "YES" : "", r.voided_by_username ?? "", r.void_reason ?? ""].map(csvCell).join(","));
  }

  const stamp = localStamp(new Date()).replace(/[- :]/g, "").slice(0, 15);
  await writeAudit({ actorUid: claims["custom:pos_uid"] || claims.sub, actorUsername: claims["cognito:username"] || null, actorRole: role, action: "report.export", entityType: "bills", entityId: null, details: { type, from, to, rows: rows.length } });

  return {
    statusCode: 200,
    headers: { "Content-Type": "text/csv", "Content-Disposition": `attachment; filename="sales-report-${type}-${stamp}.csv"` },
    body: lines.join("\r\n"),
  };
};
