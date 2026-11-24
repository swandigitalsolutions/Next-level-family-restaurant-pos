-- 008 — Index the two foreign keys that point at table_sessions.
--
-- Why. Releasing an empty table deletes its table_sessions row, and PostgreSQL
-- must then prove that no bill and no QR order still references it. Without
-- an index on the referencing column that proof is a full scan of `bills` and
-- `qr_orders`: measured at 1.5–2.5 s with 3.65 million bills (2 years at 5,000
-- orders a day), growing with every bill ever written, while the table's row
-- is locked. With these indexes: milliseconds (see
-- docs/audit/CLOUD_CAPACITY_AND_DEPLOYMENT.md).
--
-- Partial (non-null only): counter and cafe bills have no table session, so
-- they are left out and the indexes stay small.
--
-- HOW TO APPLY. `CREATE INDEX CONCURRENTLY` builds without blocking writes,
-- but it cannot run inside a transaction block. Apply this file with
--     psql -v ON_ERROR_STOP=1 -d posdb -f 008_fk_indexes.sql
-- which sends each statement separately. Do NOT wrap it in BEGIN/COMMIT, use
-- `psql --single-transaction`, or send the whole file as one query string.
--
-- If a concurrent build is interrupted, PostgreSQL leaves an INVALID index
-- behind and `IF NOT EXISTS` would then skip it silently. The check at the end
-- refuses to finish in that case: drop the index it names and re-run.
--
-- Safe to run more than once. Rollback: rollback/008_fk_indexes.down.sql.

CREATE INDEX CONCURRENTLY IF NOT EXISTS bills_table_session_idx
  ON bills (table_session_id) WHERE table_session_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS qr_orders_table_session_idx
  ON qr_orders (table_session_id) WHERE table_session_id IS NOT NULL;

DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO bad
  FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
  WHERE c.relname IN ('bills_table_session_idx', 'qr_orders_table_session_idx') AND NOT i.indisvalid;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Index build did not complete: % is INVALID. DROP INDEX CONCURRENTLY it and re-run 008.', bad;
  END IF;
END $$;
