-- Reverts 008_fk_indexes.sql. Apply with psql -f (statement by statement):
-- DROP INDEX CONCURRENTLY cannot run inside a transaction block either.
-- Nothing is lost but speed: releasing a table goes back to scanning bills.

DROP INDEX CONCURRENTLY IF EXISTS bills_table_session_idx;
DROP INDEX CONCURRENTLY IF EXISTS qr_orders_table_session_idx;
