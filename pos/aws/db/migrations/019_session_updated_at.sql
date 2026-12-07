-- 019 — When a table's bill last changed (#53). An empty table is released
-- automatically after 10 idle minutes; idle has to count from the last change,
-- not from when the table was opened, or a table a cashier just cleared to
-- re-key is freed under them. A trigger keeps it, so no write path can forget.
--
-- Safe to run more than once. Rollback: rollback/019_session_updated_at.down.sql.

ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE OR REPLACE FUNCTION table_sessions_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Unless the statement set it itself (a data fix, a test ageing a bill).
  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN NEW.updated_at := now(); END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS table_sessions_touch ON table_sessions;
CREATE TRIGGER table_sessions_touch BEFORE UPDATE ON table_sessions FOR EACH ROW EXECUTE FUNCTION table_sessions_touch();
