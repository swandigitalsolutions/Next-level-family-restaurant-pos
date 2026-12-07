-- 014 — Round-off on bills.
--
-- Why. An Indian till collects whole rupees: every FOOD, ALCOHOL and CAFE
-- bill's payable total is rounded to the nearest rupee, half-up, and the
-- difference prints as "Round off". The bill keeps it, so
-- grand_total = subtotal − discount + tax + round_off still adds up.
--
-- Additive: existing bills (and website bills, paid online to the paisa) keep
-- round_off 0 and stay valid. pos_app's table-level INSERT grant (002) covers
-- the new column; bills stay UPDATE/DELETE-revoked.
--
-- Safe to run more than once. Rollback: rollback/014_bill_round_off.down.sql.

ALTER TABLE bills ADD COLUMN IF NOT EXISTS round_off numeric(4,2) NOT NULL DEFAULT 0;
ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_round_off_check;
ALTER TABLE bills ADD CONSTRAINT bills_round_off_check CHECK (round_off BETWEEN -0.50 AND 0.50);
