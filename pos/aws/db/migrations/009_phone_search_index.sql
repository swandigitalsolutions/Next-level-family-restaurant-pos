-- 009 — Phone-number search through an index.
--
-- Why. Bill history matches the digits typed anywhere in a customer's phone
-- number ("98765" finds 9876543210 and +91 98765…). That was a regular
-- expression over every bill ever written: 3.2 s at 3.65 million bills,
-- growing with history. A trigram index answers the same "contains these
-- digits" question directly (needs 3+ digits; the app requires 4).
--
-- The expression must stay EXACTLY the one in backend lib/billSearch.ts —
-- regexp_replace(coalesce(customer_phone, ''), '\D', '', 'g') — and the index is
-- partial on customer_phone <> '-' (no phone given), which the query repeats.
--
-- pg_trgm ships with PostgreSQL and is available on DigitalOcean, AWS RDS and
-- Supabase. CREATE EXTENSION needs the database owner / admin user.
--
-- HOW TO APPLY: psql -v ON_ERROR_STOP=1 -f 009_phone_search_index.sql (each
-- statement separately; CREATE INDEX CONCURRENTLY cannot run in a transaction
-- block). Safe to re-run. Rollback: rollback/009_phone_search_index.down.sql.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX CONCURRENTLY IF NOT EXISTS bills_phone_digits_trgm_idx
  ON bills USING gin ((regexp_replace(coalesce(customer_phone, ''), '\D', '', 'g')) gin_trgm_ops)
  WHERE customer_phone <> '-';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
             WHERE c.relname = 'bills_phone_digits_trgm_idx' AND NOT i.indisvalid) THEN
    RAISE EXCEPTION 'Index build did not complete: bills_phone_digits_trgm_idx is INVALID. DROP INDEX CONCURRENTLY it and re-run 009.';
  END IF;
END $$;
