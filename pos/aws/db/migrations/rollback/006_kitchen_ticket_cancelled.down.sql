-- Reverts 006_kitchen_ticket_cancelled.sql.
--
-- Kept out of the migrations folder itself so nothing that applies "every
-- NNN_*.sql in order" runs it by accident.
--
-- Refuses while any ticket is CANCELLED: putting the old constraint back would
-- fail on those rows anyway, and rewriting them to another status would make
-- the kitchen's history say something that did not happen. Decide what those
-- rows should become first, then re-run.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM kitchen_tickets WHERE status = 'CANCELLED') THEN
    RAISE EXCEPTION 'kitchen_tickets has CANCELLED rows; resolve them before rolling back 006';
  END IF;
END $$;

ALTER TABLE kitchen_tickets DROP CONSTRAINT IF EXISTS kitchen_tickets_status_check;
ALTER TABLE kitchen_tickets ADD CONSTRAINT kitchen_tickets_status_check
  CHECK (status IN ('QUEUED','PREPARING','READY','DONE'));
