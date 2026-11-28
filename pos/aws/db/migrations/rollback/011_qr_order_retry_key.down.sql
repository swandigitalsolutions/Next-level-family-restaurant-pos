-- Reverts 011_qr_order_retry_key.sql.
--
-- Roll the server code back FIRST: the 011 code writes these columns.
--
-- What is lost: only the retry keys. Orders, bills and kitchen tickets are
-- untouched. After rollback a guest retry can again create a duplicate order.

DROP INDEX IF EXISTS qr_orders_client_ref_uq;
ALTER TABLE qr_orders DROP COLUMN IF EXISTS request_hash;
ALTER TABLE qr_orders DROP COLUMN IF EXISTS client_ref;
