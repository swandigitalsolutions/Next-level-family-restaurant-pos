-- 018 — Every kitchen ticket gets a short KOT number for its restaurant day
-- (K-0001, K-0002, ...), shown on the kitchen screen and the printed KOT (#39).
-- A counter KOT used to show only "COUNTER". The 'kot' counters row is the
-- lock that hands numbers out one at a time; the number is the day's highest
-- plus one, so it starts again at 1 each day. Older tickets keep no number.
--
-- Safe to run more than once. Rollback: rollback/018_kot_number.down.sql.

ALTER TABLE kitchen_tickets ADD COLUMN IF NOT EXISTS kot_no integer;
CREATE UNIQUE INDEX IF NOT EXISTS kitchen_tickets_day_kot_uq ON kitchen_tickets (date_key, kot_no);
INSERT INTO counters (name, value, prefix) VALUES ('kot', 0, 'K') ON CONFLICT (name) DO NOTHING;
-- #63: when the KOT was first printed. The server decides "reprint" from it
-- (a second print of a ticket), never the client.
ALTER TABLE kitchen_tickets ADD COLUMN IF NOT EXISTS kot_printed_at timestamptz;

-- #71/#77: per item id, how many of a table's counter dishes the kitchen has
-- handed over (DONE). Served dishes never leave the bill; the count moves with
-- the dish. Kept out of `items` so a hand-over does not change the bill version.
ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS served jsonb NOT NULL DEFAULT '{}'::jsonb;
