-- Reverts 013_waiter_orders.sql.
--
-- Roll the server code back FIRST: the 013 code writes these columns and the
-- 'waiter' role.
--
-- Refuses, and changes nothing, while waiter data exists: dropping the columns
-- would orphan those orders (a REJECTED status the old CHECK forbids, orders
-- with no record of who took them) and leave waiter accounts the old role
-- CHECK cannot hold. Deactivate and re-role the waiters, and resolve or export
-- their orders, before rolling back.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM qr_orders WHERE origin = 'waiter' OR status = 'REJECTED') THEN
    RAISE EXCEPTION 'qr_orders has waiter or REJECTED orders; resolve them before rolling back 013';
  END IF;
  IF EXISTS (SELECT 1 FROM users WHERE role = 'waiter') THEN
    RAISE EXCEPTION 'users has waiter accounts; change their role before rolling back 013';
  END IF;
END $$;

DELETE FROM counters WHERE name = 'waiterOrder';
ALTER TABLE kitchen_tickets DROP COLUMN IF EXISTS ordered_by_username;

DROP INDEX IF EXISTS qr_orders_resubmitted_from_uq;
DROP INDEX IF EXISTS qr_orders_waiter_idx;
ALTER TABLE qr_orders DROP CONSTRAINT IF EXISTS qr_orders_reject_check;
ALTER TABLE qr_orders DROP CONSTRAINT IF EXISTS qr_orders_waiter_origin_check;
ALTER TABLE qr_orders DROP CONSTRAINT IF EXISTS qr_orders_status_check;
ALTER TABLE qr_orders ADD CONSTRAINT qr_orders_status_check
  CHECK (status IN ('NEW','ACCEPTED','PREPARING','READY','SERVED','CANCELLED'));
ALTER TABLE qr_orders DROP COLUMN IF EXISTS resubmitted_from;
ALTER TABLE qr_orders DROP COLUMN IF EXISTS rejected_at;
ALTER TABLE qr_orders DROP COLUMN IF EXISTS rejected_by_uid;
ALTER TABLE qr_orders DROP COLUMN IF EXISTS reject_reason;
ALTER TABLE qr_orders DROP COLUMN IF EXISTS waiter_username;
ALTER TABLE qr_orders DROP COLUMN IF EXISTS waiter_uid;
ALTER TABLE qr_orders DROP CONSTRAINT IF EXISTS qr_orders_origin_check;
ALTER TABLE qr_orders DROP COLUMN IF EXISTS origin;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('admin','manager','owner','billing','kitchen','cafe_billing'));
