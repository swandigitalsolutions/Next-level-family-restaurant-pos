-- B: self-healing escalation sweep. When the manager was called for a QR order
-- left NEW too long; NULL = not yet. The sweep claims due orders atomically.
ALTER TABLE qr_orders ADD COLUMN IF NOT EXISTS escalated_at timestamptz;
CREATE INDEX IF NOT EXISTS qr_orders_escalate_idx ON qr_orders (created_at) WHERE status = 'NEW' AND escalated_at IS NULL;
-- Orders already overdue at the update were called by the old server's timer:
-- mark them handled, so the first sweep does not ring for all of them at once.
UPDATE qr_orders SET escalated_at = now() WHERE status = 'NEW' AND escalated_at IS NULL AND created_at <= now() - interval '5 minutes';
