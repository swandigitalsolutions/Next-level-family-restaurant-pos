-- Reverts 020_monthly_reports.sql. Roll the server code back FIRST.
-- This drops every saved month PDF: export them before running it.
DROP TABLE IF EXISTS monthly_reports;
