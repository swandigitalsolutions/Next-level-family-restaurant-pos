-- 017 — A table bill carries a version, so a till cannot overwrite what it
-- has not seen (R1-17).
--
-- A till that had loaded a table before a waiter order was accepted onto it
-- saved its own, older lines over the bill: the waiter's food vanished from
-- the bill while the kitchen cooked it. Every change to a session's lines,
-- status or table now bumps `version` in the same statement (the trigger
-- below, so no writer can forget), and the till's save is refused unless it
-- names the version it loaded (queries.saveTableSession).
--
-- Safe to run more than once. Rollback: rollback/017_table_session_version.down.sql.

ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION table_sessions_bump_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.items IS DISTINCT FROM OLD.items OR NEW.status IS DISTINCT FROM OLD.status OR NEW.table_id IS DISTINCT FROM OLD.table_id THEN
    NEW.version := OLD.version + 1;
  ELSE
    NEW.version := OLD.version; -- server-owned: no writer sets it by hand
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS table_sessions_version ON table_sessions;
CREATE TRIGGER table_sessions_version BEFORE UPDATE ON table_sessions
  FOR EACH ROW EXECUTE FUNCTION table_sessions_bump_version();
