-- 021: #76 Owner's account (no-charge, "NC") bills. Such a bill is an ordinary
-- numbered bill with payment_method 'OWNER': its items keep their prices, so
-- subtotal is the value given away, but tax and grand_total are 0. The reports
-- leave it out of sales and show it on its own line.
-- An optional note from whoever settled it (who is bills.created_by_uid).
ALTER TABLE bills ADD COLUMN IF NOT EXISTS note text CHECK (note IS NULL OR length(note) <= 200);
-- The owner's unread badge: Owner's account bills newer than this are unread.
ALTER TABLE users ADD COLUMN IF NOT EXISTS owner_account_seen_at timestamptz;
CREATE INDEX IF NOT EXISTS bills_owner_account_idx ON bills (created_at) WHERE payment_method = 'OWNER';
