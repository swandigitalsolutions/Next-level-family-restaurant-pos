-- 015 — A kitchen ticket can come from the counter.
--
-- Dishes the cashier saves to a table at the till now go to the kitchen like
-- an accepted QR order (F1). Those tickets have no order row behind them, so
-- they get their own source; source_id is the table session plus a suffix.
--
-- Safe to run more than once: widens a CHECK constraint, no data change.
-- Rollback: rollback/015_counter_kot.down.sql.

ALTER TABLE kitchen_tickets DROP CONSTRAINT IF EXISTS kitchen_tickets_source_check;
ALTER TABLE kitchen_tickets ADD CONSTRAINT kitchen_tickets_source_check
  CHECK (source IN ('qr','website','counter'));
