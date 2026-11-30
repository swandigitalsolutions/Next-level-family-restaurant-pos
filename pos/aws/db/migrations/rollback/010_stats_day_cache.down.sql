-- Reverts 010_stats_day_cache.sql. Roll the server code back FIRST (the 010
-- code reads and writes this table). Nothing is lost: the table is only a
-- cache of figures that are always recomputable from the bills.

DROP TABLE IF EXISTS stats_day_cache;
