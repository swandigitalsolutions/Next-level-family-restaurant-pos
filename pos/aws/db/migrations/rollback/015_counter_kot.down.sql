-- Reverts 015_counter_kot.sql. Refuses while any counter ticket exists, rather
-- than delete the kitchen's history silently.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM kitchen_tickets WHERE source = 'counter') THEN
    RAISE EXCEPTION 'kitchen_tickets has counter rows; resolve them before rolling back 015';
  END IF;
END $$;

ALTER TABLE kitchen_tickets DROP CONSTRAINT IF EXISTS kitchen_tickets_source_check;
ALTER TABLE kitchen_tickets ADD CONSTRAINT kitchen_tickets_source_check
  CHECK (source IN ('qr','website'));
