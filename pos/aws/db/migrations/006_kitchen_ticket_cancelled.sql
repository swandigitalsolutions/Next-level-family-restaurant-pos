-- 006 — A kitchen ticket can be CANCELLED.
--
-- Why. Reception can cancel a QR (or website) order after accepting it to the
-- kitchen — the guest left, the order was a mistake. Until now that only
-- changed the order: its kitchen ticket stayed QUEUED on the kitchen screen,
-- so the cooks went on making food nobody would pay for, while the guest's
-- phone already said "Cancelled". The cancel now closes the ticket in the same
-- transaction, and this is the state it closes it into. DONE was not used for
-- it on purpose: DONE means "handed over", and the kitchen's history should say
-- what actually happened.
--
-- Safe to run more than once. Adds a value to a CHECK constraint, nothing
-- else: no table rewrite, no data change. Rollback:
-- rollback/006_kitchen_ticket_cancelled.down.sql (refuses while any ticket is
-- CANCELLED, rather than lose that history silently).

ALTER TABLE kitchen_tickets DROP CONSTRAINT IF EXISTS kitchen_tickets_status_check;
ALTER TABLE kitchen_tickets ADD CONSTRAINT kitchen_tickets_status_check
  CHECK (status IN ('QUEUED','PREPARING','READY','DONE','CANCELLED'));
