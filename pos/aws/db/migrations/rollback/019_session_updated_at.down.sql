-- Reverts 019_session_updated_at.sql.
--
-- Roll the server code back FIRST: the 019 code reads updated_at for the idle release.
DROP TRIGGER IF EXISTS table_sessions_touch ON table_sessions;
DROP FUNCTION IF EXISTS table_sessions_touch();
ALTER TABLE table_sessions DROP COLUMN IF EXISTS updated_at;
