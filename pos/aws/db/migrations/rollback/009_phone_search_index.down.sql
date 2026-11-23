-- Reverts 009_phone_search_index.sql (apply with psql -f, statement by
-- statement). Phone search keeps working, as a full scan again.
-- The pg_trgm extension is left installed: other objects may use it, and it
-- is harmless. Remove it by hand only if nothing depends on it.

DROP INDEX CONCURRENTLY IF EXISTS bills_phone_digits_trgm_idx;
