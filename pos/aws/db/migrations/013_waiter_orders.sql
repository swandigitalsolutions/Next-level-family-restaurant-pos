-- 013 — Waiter tablet ordering (FEAT-W).
--
-- Why. Waiters take orders at the table on a tablet. A waiter order is a
-- qr_orders row with origin='waiter', so it reuses the whole QR pipeline:
-- reception's Live Orders board and ring, accept to kitchen (the KOT is unique
-- per (source, source_id)), the kitchen status flow, and the table bill.
-- There is no second order, ticket, menu or billing table.
-- See docs/features/WAITER_ORDERING_PLAN.md.
--
-- What it changes, all additive:
--   users.role         may be 'waiter'
--   qr_orders          origin, the waiter who placed it, reject reason/by/at,
--                      the order it was resubmitted from; status may be REJECTED
--   kitchen_tickets    ordered_by_username, so the KOT names the waiter
--   counters           'waiterOrder', so waiter orders read WTR-000001
--
-- Existing rows become origin='guest' through the column default, which is
-- what they are. Privileges: pos_app's table-level grants (002) already cover
-- columns added to these tables; nothing here touches bills or the ledger.
--
-- Safe to run more than once. Rollback: rollback/013_waiter_orders.down.sql.

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('admin','manager','owner','billing','kitchen','cafe_billing','waiter'));

ALTER TABLE qr_orders ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'guest';
ALTER TABLE qr_orders DROP CONSTRAINT IF EXISTS qr_orders_origin_check;
ALTER TABLE qr_orders ADD CONSTRAINT qr_orders_origin_check CHECK (origin IN ('guest','waiter'));
ALTER TABLE qr_orders ADD COLUMN IF NOT EXISTS waiter_uid text REFERENCES users(uid);
ALTER TABLE qr_orders ADD COLUMN IF NOT EXISTS waiter_username text;
ALTER TABLE qr_orders ADD COLUMN IF NOT EXISTS reject_reason text;
ALTER TABLE qr_orders ADD COLUMN IF NOT EXISTS rejected_by_uid text REFERENCES users(uid);
ALTER TABLE qr_orders ADD COLUMN IF NOT EXISTS rejected_at timestamptz;
ALTER TABLE qr_orders ADD COLUMN IF NOT EXISTS resubmitted_from text REFERENCES qr_orders(public_ref);

ALTER TABLE qr_orders DROP CONSTRAINT IF EXISTS qr_orders_status_check;
ALTER TABLE qr_orders ADD CONSTRAINT qr_orders_status_check
  CHECK (status IN ('NEW','ACCEPTED','PREPARING','READY','SERVED','CANCELLED','REJECTED'));

-- A waiter order always names its waiter, and only a waiter order does.
ALTER TABLE qr_orders DROP CONSTRAINT IF EXISTS qr_orders_waiter_origin_check;
ALTER TABLE qr_orders ADD CONSTRAINT qr_orders_waiter_origin_check
  CHECK ((origin = 'waiter') = (waiter_uid IS NOT NULL));

-- A rejected order says why and who; nothing else carries a reason.
ALTER TABLE qr_orders DROP CONSTRAINT IF EXISTS qr_orders_reject_check;
ALTER TABLE qr_orders ADD CONSTRAINT qr_orders_reject_check
  CHECK ((status = 'REJECTED') = (reject_reason IS NOT NULL AND rejected_by_uid IS NOT NULL AND rejected_at IS NOT NULL));

-- "My orders" for one waiter, newest first; and at most one resubmission of a
-- rejected order, so a double tap on "Edit & resubmit" cannot make two.
CREATE INDEX IF NOT EXISTS qr_orders_waiter_idx ON qr_orders (waiter_uid, created_at DESC) WHERE waiter_uid IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS qr_orders_resubmitted_from_uq ON qr_orders (resubmitted_from) WHERE resubmitted_from IS NOT NULL;

ALTER TABLE kitchen_tickets ADD COLUMN IF NOT EXISTS ordered_by_username text;

INSERT INTO counters (name, value, prefix) VALUES ('waiterOrder', 0, 'WTR')
  ON CONFLICT (name) DO NOTHING;

COMMENT ON COLUMN qr_orders.origin IS 'guest = placed from the table QR code; waiter = placed by staff on the waiter tablet';
COMMENT ON COLUMN qr_orders.resubmitted_from IS 'the REJECTED order this one replaces; the rejected row is kept unchanged';
COMMENT ON COLUMN kitchen_tickets.ordered_by_username IS 'the waiter who took the order, shown on the KOT; null for guest and website orders';
