-- Reverts 023_bill_charges.sql.
--
-- Roll the server code back FIRST: the 023 code writes these columns.
--
-- Refuses, and changes nothing, while any bill carries a charge: bills are
-- append-only, and dropping the columns would leave those bills' grand totals
-- no longer adding up.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM bills WHERE ac_charge <> 0 OR packing_charge <> 0 OR charges_tax <> 0) THEN
    RAISE EXCEPTION 'bills carry AC Hall or Packing charges; rolling back 023 would break their totals';
  END IF;
END $$;

ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_ac_charge_check;
ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_packing_charge_check;
ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_charges_tax_check;
ALTER TABLE bills DROP COLUMN IF EXISTS ac_charge;
ALTER TABLE bills DROP COLUMN IF EXISTS packing_charge;
ALTER TABLE bills DROP COLUMN IF EXISTS charges_tax;
