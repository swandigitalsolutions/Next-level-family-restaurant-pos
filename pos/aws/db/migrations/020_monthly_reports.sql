-- 020: the owner's month reports (#70). Each closed month's report is saved
-- once as a PDF, so it never changes after; nothing here is ever deleted.
CREATE TABLE IF NOT EXISTS monthly_reports (
  month      text PRIMARY KEY CHECK (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  pdf        bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON monthly_reports TO pos_app;
