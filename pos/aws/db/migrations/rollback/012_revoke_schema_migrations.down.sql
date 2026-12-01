-- Reverts 012_revoke_schema_migrations.sql: gives pos_app back the grant on the
-- migration ledger that 002's blanket GRANT used to hand it.
--
-- Nothing in the server needs it; roll back only to return to the exact
-- pre-012 privilege state. Also delete the '012_revoke_schema_migrations' row
-- from schema_migrations, or the migration will not run again.
--
-- What is lost: the protection of the ledger from the application role.
-- (A later re-run of 002 removes this grant again.)

DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pos_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON schema_migrations TO pos_app';
  END IF;
END $$;
