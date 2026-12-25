-- Reverts 024_order_change_requests.sql.
--
-- Roll the server code back FIRST: the 024 code reads and writes these.
--
-- Drops the request history (the audit log keeps every request and decision)
-- and the kitchen tickets' edit marks. Refuses while a request is still
-- PENDING, so no waiter's open request is silently lost.

DO $$
BEGIN
  IF to_regclass('public.order_change_requests') IS NOT NULL
     AND EXISTS (SELECT 1 FROM order_change_requests WHERE status = 'PENDING') THEN
    RAISE EXCEPTION 'waiter edit/delete requests are still pending; decide them before rolling back 024';
  END IF;
END $$;

DROP TABLE IF EXISTS order_change_requests;
ALTER TABLE kitchen_tickets DROP COLUMN IF EXISTS edited_at;
ALTER TABLE kitchen_tickets DROP COLUMN IF EXISTS edit_changes;
ALTER TABLE kitchen_tickets DROP COLUMN IF EXISTS edit_seen_at;
ALTER TABLE kitchen_tickets DROP COLUMN IF EXISTS edit_printed_at;
ALTER TABLE qr_orders DROP COLUMN IF EXISTS edited_at;
