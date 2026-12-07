-- 016 — A table can be archived.
--
-- "Delete table" (tablesAdmin.deleteTable) hard-deletes a table nothing ever
-- referred to. A table with history (sessions, bills, QR orders) is archived
-- instead: hidden from the tills, the waiter tablet, the table lists and the
-- QR menu, while its history stays intact. Its name is free for a new table,
-- so table_no is unique among live tables only.
--
-- Safe to run more than once. Rollback: rollback/016_table_archive.down.sql.

ALTER TABLE restaurant_tables ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false;
DROP INDEX IF EXISTS restaurant_tables_table_no_uq;
CREATE UNIQUE INDEX IF NOT EXISTS restaurant_tables_table_no_live_uq ON restaurant_tables (table_no) WHERE NOT archived;
