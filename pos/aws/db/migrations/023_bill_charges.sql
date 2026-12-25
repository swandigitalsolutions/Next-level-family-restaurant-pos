-- 023: AC Hall and Packing charges on food bills (25 Dec 2026 owner request).
--
-- Why. Guests seated in the AC hall pay a flat ₹15, and takeaway orders carry
-- a packing charge the cashier types per order. Each is its own line on the
-- bill, taxed at the bill's food GST rate, so they are stored as amounts on
-- the bill, like round_off, and never as fake menu items (which would leak
-- into dish sales and stock).
--
-- What it changes, all additive:
--   bills.ac_charge       the AC Hall charge on this bill (0 or the server's AC_HALL_CHARGE)
--   bills.packing_charge  the packing charge the cashier entered (0 = none)
--   bills.charges_tax     the GST on those two charges, already included in bills.tax
-- so that  grand_total = subtotal − discount + ac_charge + packing_charge + tax + round_off
-- and      tax = Σ items[].taxAmount + charges_tax.
--
-- Existing bills read 0 through the defaults: nothing about them changes.
-- pos_app's grants on bills (002) already cover new columns.
--
-- Safe to run more than once. Rollback: rollback/023_bill_charges.down.sql.

ALTER TABLE bills ADD COLUMN IF NOT EXISTS ac_charge numeric(10,2) NOT NULL DEFAULT 0;
ALTER TABLE bills ADD COLUMN IF NOT EXISTS packing_charge numeric(10,2) NOT NULL DEFAULT 0;
ALTER TABLE bills ADD COLUMN IF NOT EXISTS charges_tax numeric(10,2) NOT NULL DEFAULT 0;

ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_ac_charge_check;
ALTER TABLE bills ADD CONSTRAINT bills_ac_charge_check CHECK (ac_charge >= 0);
ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_packing_charge_check;
ALTER TABLE bills ADD CONSTRAINT bills_packing_charge_check CHECK (packing_charge >= 0);
ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_charges_tax_check;
ALTER TABLE bills ADD CONSTRAINT bills_charges_tax_check CHECK (charges_tax >= 0);

COMMENT ON COLUMN bills.ac_charge IS 'AC Hall Charges on a food bill; 0 when the AC Hall toggle was off';
COMMENT ON COLUMN bills.packing_charge IS 'Packing Charges the cashier entered on a food bill; 0 = none';
COMMENT ON COLUMN bills.charges_tax IS 'GST on ac_charge + packing_charge at the bill''s food rate; included in tax';
