-- Reverts 021_owner_account.sql. Roll the server code back FIRST.
-- Owner's account bills stay (payment_method 'OWNER'); only the notes and the owner's read mark go.
DROP INDEX IF EXISTS bills_owner_account_idx;
ALTER TABLE users DROP COLUMN IF EXISTS owner_account_seen_at;
ALTER TABLE bills DROP COLUMN IF EXISTS note;
