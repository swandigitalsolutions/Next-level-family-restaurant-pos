DROP INDEX IF EXISTS qr_orders_escalate_idx;
ALTER TABLE qr_orders DROP COLUMN IF EXISTS escalated_at;
