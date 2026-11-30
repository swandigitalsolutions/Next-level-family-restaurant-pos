-- 010 — Per-day dashboard summaries for closed days.
--
-- Why. The dashboard's 30-day figures (trend, payment mix, busiest hours, top
-- items) were recomputed from every bill of the last 30 days after each burst
-- of sales — four aggregations, one of them unpacking every bill's items. In
-- a 100-session load test that ran 460 times in 330 s and used more than a
-- full database core; it grows with daily volume.
--
-- Now each CLOSED day (two or more days ago) is summarised once and reused.
-- Today and yesterday are always computed live from the bills. A summary
-- records how many cancellations its day had when it was computed; the
-- backend recomputes it whenever that differs from bill_voids, and a
-- cancellation deletes its day's summary in the same transaction
-- (backend lib/statsService.ts). It is a cache: deleting rows (or the whole
-- table's contents) is always safe — they are rebuilt from the bills.
--
-- Unrelated to the older, unused `stats_daily` table from the Firestore era,
-- which is left untouched.
--
-- Safe to run more than once. Rollback: rollback/010_stats_day_cache.down.sql.

CREATE TABLE IF NOT EXISTS stats_day_cache (
  date_key     text PRIMARY KEY,
  -- [{type, n, paise}], [{method, n, paise}], [{hour, n, paise}], [{name, qty, paise}]
  by_type      jsonb NOT NULL,
  by_payment   jsonb NOT NULL,
  by_hour      jsonb NOT NULL,
  items        jsonb NOT NULL,
  -- cancellations recorded for this day when the summary was computed
  voids        integer NOT NULL,
  computed_at  timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON stats_day_cache TO pos_app;

-- On Supabase, the same lock as 005: no access for the public API roles, and
-- row level security with a pos_app-only policy. Does nothing elsewhere.
DO $$
DECLARE api_role text;
BEGIN
  IF NOT (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')) THEN
    RETURN;
  END IF;
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role);
    EXECUTE format('REVOKE ALL ON stats_day_cache FROM %I', api_role);
  END LOOP;
  ALTER TABLE stats_day_cache ENABLE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'stats_day_cache' AND policyname = 'pos_app_all') THEN
    CREATE POLICY pos_app_all ON stats_day_cache FOR ALL TO pos_app USING (true) WITH CHECK (true);
  END IF;
END $$;
