-- 012 — The application role has no business with the migration ledger.
--
-- Why. migrate.sh and the AWS migrate task create schema_migrations BEFORE
-- they run 002_privileges.sql, so 002's blanket
-- "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES ... TO pos_app" covered
-- the ledger too. The application role could then record a migration as
-- applied (so it would never run) or delete a record (so a one-time step runs
-- again). The server never reads this table; only the migration tooling does,
-- as the database owner.
--
-- 002 now re-revokes this whenever it is re-run (as 003's error message tells
-- operators to do), the same way it already does for bill_voids.
--
-- Privileges only: no data, no lock beyond a brief one on a tiny table. Safe
-- to run more than once, and a no-op where the ledger does not exist.
-- Rollback: rollback/012_revoke_schema_migrations.down.sql.

DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pos_app') THEN
    EXECUTE 'REVOKE ALL ON schema_migrations FROM pos_app';
  END IF;
END $$;
