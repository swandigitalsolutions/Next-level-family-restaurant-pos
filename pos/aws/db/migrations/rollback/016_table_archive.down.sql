-- Reverts 016_table_archive.sql.
--
-- Roll the server code back FIRST: the 016 code reads and writes this column.
--
-- Refuses, and changes nothing, while any table is archived: dropping the
-- column would put those tables back on the tills and their QR codes back in use.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM restaurant_tables WHERE archived) THEN
    RAISE EXCEPTION 'restaurant_tables has archived rows; rolling back 016 would bring them back';
  END IF;
END $$;

DROP INDEX IF EXISTS restaurant_tables_table_no_live_uq;
CREATE UNIQUE INDEX IF NOT EXISTS restaurant_tables_table_no_uq ON restaurant_tables (table_no);
ALTER TABLE restaurant_tables DROP COLUMN IF EXISTS archived;
