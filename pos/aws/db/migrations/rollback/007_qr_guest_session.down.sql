-- Reverts 007_qr_guest_session.sql.
--
-- Roll the server code back FIRST: the 007 code writes and filters on this
-- column and fails without it.
--
-- What is lost: only the link between each QR order and the guest phone that
-- placed it. Orders, bills and kitchen tickets are untouched. After rollback
-- the old behaviour returns — a table's QR code alone lists that table's
-- orders for the day — which is the privacy problem 007 fixed.

ALTER TABLE qr_orders DROP COLUMN IF EXISTS guest_session_hash;
