-- 024: Waiter edit and delete requests (25 Dec 2026 owner request).
--
-- Why. Guests add or drop dishes after a waiter's order was accepted. The
-- waiter asks; billing approves or rejects; an approved edit changes the table
-- bill and the kitchen ticket together, and the kitchen is told loudly.
-- A pending (not yet accepted) order is edited in place, with no request.
--
-- What it changes, all additive:
--   order_change_requests   one row per request, its own PENDING → APPROVED /
--                           REJECTED / WITHDRAWN life; at most one PENDING per order
--   kitchen_tickets         edited_at, edit_changes (the diff), edit_seen_at
--                           (a cook tapped Seen), edit_printed_at (the EDITED KOT
--                           for the latest edit has printed)
--   qr_orders.edited_at     a pending order the waiter edited in place
--
-- Nothing here touches bills or the ledger.
--
-- Safe to run more than once. Rollback: rollback/024_order_change_requests.down.sql.

CREATE TABLE IF NOT EXISTS order_change_requests (
  id                    text PRIMARY KEY DEFAULT ('ocr_' || gen_random_uuid()::text),
  order_ref             text NOT NULL REFERENCES qr_orders(public_ref),
  kind                  text NOT NULL,
  items                 jsonb,          -- edit: the full new item list as priced; null for delete
  reason                text,           -- delete: required; edit: optional
  status                text NOT NULL DEFAULT 'PENDING',
  requested_by_uid      text NOT NULL REFERENCES users(uid),
  requested_by_username text,
  requested_at          timestamptz NOT NULL DEFAULT now(),
  decided_by_uid        text REFERENCES users(uid),
  decided_by_username   text,
  decided_at            timestamptz,
  decision_note         text,           -- why it was rejected, shown to the waiter
  retry_key             text UNIQUE     -- a resent request is the same request
);

ALTER TABLE order_change_requests DROP CONSTRAINT IF EXISTS order_change_requests_kind_check;
ALTER TABLE order_change_requests ADD CONSTRAINT order_change_requests_kind_check CHECK (kind IN ('edit','delete'));
ALTER TABLE order_change_requests DROP CONSTRAINT IF EXISTS order_change_requests_status_check;
ALTER TABLE order_change_requests ADD CONSTRAINT order_change_requests_status_check
  CHECK (status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN'));
-- An edit says what the order becomes; a delete says why.
ALTER TABLE order_change_requests DROP CONSTRAINT IF EXISTS order_change_requests_shape_check;
ALTER TABLE order_change_requests ADD CONSTRAINT order_change_requests_shape_check
  CHECK ((kind = 'edit' AND items IS NOT NULL) OR (kind = 'delete' AND reason IS NOT NULL));

-- One open request per order, so a double tap cannot queue two.
CREATE UNIQUE INDEX IF NOT EXISTS order_change_requests_one_pending_uq
  ON order_change_requests (order_ref) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS order_change_requests_status_idx ON order_change_requests (status, requested_at);
CREATE INDEX IF NOT EXISTS order_change_requests_order_idx ON order_change_requests (order_ref, requested_at DESC);

GRANT SELECT, INSERT, UPDATE ON order_change_requests TO pos_app;

ALTER TABLE kitchen_tickets ADD COLUMN IF NOT EXISTS edited_at timestamptz;
ALTER TABLE kitchen_tickets ADD COLUMN IF NOT EXISTS edit_changes jsonb;
ALTER TABLE kitchen_tickets ADD COLUMN IF NOT EXISTS edit_seen_at timestamptz;
ALTER TABLE kitchen_tickets ADD COLUMN IF NOT EXISTS edit_printed_at timestamptz;

ALTER TABLE qr_orders ADD COLUMN IF NOT EXISTS edited_at timestamptz;

COMMENT ON TABLE order_change_requests IS 'a waiter''s request to edit or delete an accepted order; billing decides';
COMMENT ON COLUMN kitchen_tickets.edit_changes IS '{added:[{itemId,name,qty,note}], removed:[{itemId,name,qty}]} of the latest approved edit';
COMMENT ON COLUMN qr_orders.edited_at IS 'a pending waiter order edited in place before billing accepted it';
