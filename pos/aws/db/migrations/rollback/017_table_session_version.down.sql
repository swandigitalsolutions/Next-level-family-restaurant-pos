-- Reverts 017_table_session_version.sql.
--
-- Roll the server code back FIRST: the 017 code requires and returns `version`.
-- Nothing is lost but the version numbers themselves.

DROP TRIGGER IF EXISTS table_sessions_version ON table_sessions;
DROP FUNCTION IF EXISTS table_sessions_bump_version();
ALTER TABLE table_sessions DROP COLUMN IF EXISTS version;
