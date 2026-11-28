-- 011 — Retry key for guest QR orders.
--
-- Why. A guest whose phone lost the reply to "Place order" and tapped again
-- created a second order; reception had to spot and ignore it. The guest's
-- phone now sends one random key per cart (`client_ref`) and repeats it on
-- every retry, including after a page reload. The server returns the order
-- that key already created instead of creating another (qrApi.ts).
--
--   client_ref    the phone's key; unique, so two simultaneous retries can
--                 never both insert.
--   request_hash  sha256 of what was ordered under that key; the same key with
--                 a different cart is refused rather than silently matched.
--
-- Additive: two nullable columns and a partial unique index on a small table
-- (a brief lock; old rows have no key and are not indexed). Safe to run more
-- than once. Rollback: rollback/011_qr_order_retry_key.down.sql.

ALTER TABLE qr_orders ADD COLUMN IF NOT EXISTS client_ref text;
ALTER TABLE qr_orders ADD COLUMN IF NOT EXISTS request_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS qr_orders_client_ref_uq ON qr_orders (client_ref) WHERE client_ref IS NOT NULL;

COMMENT ON COLUMN qr_orders.client_ref IS
  'guest phone''s retry key for one cart; a repeat returns the existing order (qrApi.ts)';
COMMENT ON COLUMN qr_orders.request_hash IS
  'sha256 of the order placed under client_ref; a different cart under the same key is refused';
