-- 007 — QR orders belong to the guest session that placed them.
--
-- Why. A table's QR code is printed and permanent. Until now it was enough,
-- on its own, to read every order placed at that table today — with each
-- party's name and notes — through GET /api/qr/tables/<token>/orders. An
-- earlier guest who kept a photo of the code could see later guests' orders.
-- The server now issues each guest's phone a signed session when it first
-- orders (backend lib/guestSession.ts) and stores only its SHA-256 here;
-- reading an order requires the session that placed it.
--
-- Orders placed before this migration have no session and so can no longer be
-- read by any guest (staff screens are unaffected). Apply outside service
-- hours so no guest is watching an order at that moment.
--
-- Additive: one nullable column, no table rewrite, safe to run more than once.
-- No new table, so 005's Supabase lockdown still covers everything.
-- Rollback: rollback/007_qr_guest_session.down.sql.

ALTER TABLE qr_orders ADD COLUMN IF NOT EXISTS guest_session_hash text;

COMMENT ON COLUMN qr_orders.guest_session_hash IS
  'sha256 hex of the guest session that placed the order; reading it requires that session (lib/guestSession.ts)';
