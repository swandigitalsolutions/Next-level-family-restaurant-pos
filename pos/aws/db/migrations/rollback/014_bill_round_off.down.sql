-- Reverts 014_bill_round_off.sql.
--
-- Roll the server code back FIRST: the 014 code writes this column.
--
-- Refuses, and changes nothing, while any bill carries a round-off: bills are
-- append-only, and dropping it would leave those bills' grand totals no longer
-- adding up.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM bills WHERE round_off <> 0) THEN
    RAISE EXCEPTION 'bills carry a round-off; rolling back 014 would break their totals';
  END IF;
END $$;

ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_round_off_check;
ALTER TABLE bills DROP COLUMN IF EXISTS round_off;
