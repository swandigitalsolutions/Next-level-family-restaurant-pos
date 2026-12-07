-- Reverts 018_kot_number.sql.
--
-- Roll the server code back FIRST: the 018 code writes kot_no on every ticket.
-- Nothing is lost but the KOT numbers themselves.
DELETE FROM counters WHERE name = 'kot';
DROP INDEX IF EXISTS kitchen_tickets_day_kot_uq;
ALTER TABLE kitchen_tickets DROP COLUMN IF EXISTS kot_no;
