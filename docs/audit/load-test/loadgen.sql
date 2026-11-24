-- Synthetic history for the ISOLATED load-test database posdb_load only.
-- Lives in its own schema; the application never reads it.
CREATE SCHEMA IF NOT EXISTS loadgen;

DROP TABLE IF EXISTS loadgen.cat;
CREATE TABLE loadgen.cat AS
SELECT CASE kind WHEN 'food' THEN 'FOOD' WHEN 'alcohol' THEN 'ALCOHOL' ELSE 'CAFE' END AS kind_t,
       row_number() OVER (PARTITION BY kind ORDER BY id) - 1 AS idx,
       id, name, price, coalesce(brand, '') AS brand, coalesce(bottle_size, '') AS bottle
FROM catalog WHERE status = 'active';
CREATE INDEX ON loadgen.cat (kind_t, idx);
DROP TABLE IF EXISTS loadgen.cnt;
CREATE TABLE loadgen.cnt AS SELECT kind_t, count(*)::int AS n FROM loadgen.cat GROUP BY kind_t;

-- Like JS padStart(6, "0"): pads, never truncates (SQL lpad truncates).
CREATE OR REPLACE FUNCTION loadgen.pad6(n bigint) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN length(n::text) >= 6 THEN n::text ELSE lpad(n::text, 6, '0') END $$;

-- Same rule as lib/normalize.ts searchTokens().
CREATE OR REPLACE FUNCTION loadgen.tokens(bn text, cname text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT array_agg(DISTINCT t) FROM (
    SELECT lower(bn) AS t
    UNION ALL
    SELECT left(w, i) FROM (
      SELECT lower(bn) AS w
      UNION ALL SELECT x FROM regexp_split_to_table(lower(cname), '[\s,._-]+') AS x WHERE x <> ''
    ) words, generate_series(2, least(length(w), 24)) AS i
    UNION ALL
    SELECT w FROM regexp_split_to_table(lower(cname), '[\s,._-]+') AS w WHERE length(w) = 1
  ) s;
$$;

-- One day of trading. Returns the number of FOOD, ALC, CAFE bills written so
-- the caller can continue each bill-number series.
CREATE OR REPLACE FUNCTION loadgen.gen_day(d date, n int, ofs_food int, ofs_alc int, ofs_cafe int, ofs_qr int)
RETURNS TABLE (food int, alc int, cafe int, qr int) LANGUAGE plpgsql AS $$
DECLARE
  hrs int[] := ARRAY[11,11,12,12,12,12,13,13,13,13,13,13,14,14,14,14,15,15,16,16,17,17,18,18,
                     19,19,19,19,20,20,20,20,20,20,20,21,21,21,21,21,21,21,22,22,22,22,23,23];
  firsts text[] := ARRAY['Ravi','Asha','Kiran','Meera','Arjun','Priya','Vikram','Divya','Suresh','Lakshmi',
                         'Rahul','Anita','Manoj','Kavya','Sanjay','Pooja','Naveen','Deepa','Rajesh','Sneha','-','Walk-in','Guest'];
  lasts text[]  := ARRAY['Kumar','Reddy','Sharma','Rao','Nair','Iyer','Gupta','Patel','Singh','Das','',''];
  uids text[];
  dk text := to_char(d, 'YYYY-MM-DD');
BEGIN
  SELECT array_agg(uid) INTO uids FROM users WHERE role IN ('billing','manager','admin','cafe_billing');

  CREATE TEMP TABLE day_bills ON COMMIT DROP AS
  WITH base AS (
    SELECT g,
      CASE WHEN g % 20 < 14 THEN 'FOOD' WHEN g % 20 < 18 THEN 'ALCOHOL' ELSE 'CAFE' END AS type,
      hrs[1 + floor(random() * array_length(hrs, 1))::int] AS hr,
      floor(random() * 3600)::int AS secs,
      1 + floor(random() * 4)::int AS nlines,
      random() AS r1, random() AS r2, random() AS r3
    FROM generate_series(1, n) g
  ), stamped AS (
    SELECT *, ((d + make_interval(hours => hr, secs => secs)) AT TIME ZONE 'Asia/Kolkata') AS created_at
    FROM base
  )
  SELECT *, row_number() OVER (PARTITION BY type ORDER BY created_at, g) AS rn FROM stamped;

  -- Random picks are fixed in a table first: a volatile random() inside a
  -- lateral subquery can be re-evaluated in the join condition, which silently
  -- dropped ~14% of bills in the first trial.
  CREATE TEMP TABLE day_picks ON COMMIT DROP AS
  SELECT b.g, b.type, k, 1 + floor(random() * 3)::int AS qty, floor(random() * 100000)::int AS pick
  FROM day_bills b CROSS JOIN LATERAL generate_series(1, b.nlines) AS k;

  CREATE TEMP TABLE day_lines ON COMMIT DROP AS
  SELECT q.g,
         jsonb_agg(jsonb_build_object('itemName', c.name, 'price', c.price, 'qty', q.qty, 'lineTotal', c.price * q.qty)
                   || CASE WHEN q.type = 'ALCOHOL' THEN jsonb_build_object('brand', c.brand, 'bottleSize', c.bottle, 'taxRate', 18) ELSE '{}'::jsonb END) AS items,
         sum(c.price * q.qty) AS sub,
         sum(CASE WHEN q.type = 'ALCOHOL' THEN round(c.price * q.qty * 0.18, 2) ELSE 0 END) AS tax
  FROM day_picks q
  JOIN loadgen.cnt n ON n.kind_t = q.type
  JOIN loadgen.cat c ON c.kind_t = q.type AND c.idx = q.pick % n.n
  GROUP BY q.g;

  INSERT INTO bills (id, bill_no, bill_no_lower, type, source, table_id, customer_name, customer_phone, customer_name_lower,
                     search_tokens, subtotal, discount, tax, grand_total, payment_method, status, created_by_uid, created_at,
                     date_key, hour, items)
  SELECT 'bill_load_' || dk || '_' || b.g,
         x.bill_no, lower(x.bill_no), b.type,
         CASE WHEN b.type = 'CAFE' THEN 'cafe' WHEN b.r1 < 0.6 THEN 'table' ELSE 'counter' END,
         CASE WHEN b.type <> 'CAFE' AND b.r1 < 0.6 THEN 'tbl_l' || (1 + (b.g % 40)) END,
         x.cname,
         CASE WHEN b.r2 < 0.4 THEN '9' || lpad(floor(b.r3 * 999999999)::text, 9, '0') ELSE '-' END,
         lower(x.cname),
         loadgen.tokens(x.bill_no, x.cname),
         l.sub, x.disc, l.tax, l.sub + l.tax - x.disc,
         CASE WHEN b.r3 < 0.5 THEN 'Cash' WHEN b.r3 < 0.85 THEN 'UPI' ELSE 'Card' END,
         'confirmed', uids[1 + (b.g % array_length(uids, 1))], b.created_at, dk, b.hr, l.items
  FROM day_bills b
  JOIN day_lines l USING (g)
  CROSS JOIN LATERAL (
    SELECT CASE b.type WHEN 'FOOD' THEN 'FOOD-' || loadgen.pad6(ofs_food + b.rn)
                       WHEN 'ALCOHOL' THEN 'ALC-' || loadgen.pad6(ofs_alc + b.rn)
                       ELSE 'CAFE-' || loadgen.pad6(ofs_cafe + b.rn) END AS bill_no,
           trim(firsts[1 + (b.g * 7 % array_length(firsts, 1))] || ' ' || lasts[1 + (b.g * 3 % array_length(lasts, 1))]) AS cname,
           CASE WHEN b.r2 > 0.95 THEN round(l.sub * 0.10, 2) ELSE 0 END AS disc
  ) x;

  INSERT INTO audit_log (actor_uid, actor_username, actor_role, action, entity_type, entity_id, details, created_at)
  SELECT b.created_by_uid, NULL, 'billing', 'bill.create',
         CASE b.type WHEN 'FOOD' THEN 'food_bill' WHEN 'ALCOHOL' THEN 'alcohol_bill' ELSE 'cafe_bill' END,
         b.id, jsonb_build_object('bill_no', b.bill_no, 'grand_total', b.grand_total), b.created_at
  FROM bills b WHERE b.date_key = dk AND b.id LIKE 'bill_load_%';

  INSERT INTO bill_voids (bill_id, bill_no, grand_total, date_key, reason, voided_by_uid, voided_by_username, voided_at)
  SELECT b.id, b.bill_no, b.grand_total, b.date_key, 'Synthetic: wrong table', uids[1], 'manager', b.created_at + interval '10 minutes'
  FROM bills b JOIN day_bills db ON b.id = 'bill_load_' || dk || '_' || db.g
  WHERE b.date_key = dk AND db.r1 > 0.995;

  -- A quarter of food bills began as a QR order that went through the kitchen.
  INSERT INTO qr_orders (public_ref, order_no, table_id, table_no, customer_name, status, subtotal, tax, grand_total,
                         pushed_to_bill, created_at, updated_at, date_key, items, kitchen_status, guest_session_hash)
  SELECT md5('qr' || dk || b.g), 'QR-' || loadgen.pad6(ofs_qr + row_number() OVER (ORDER BY b.created_at, b.g)),
         'tbl_l' || (1 + (b.g % 40)), 'L' || (1 + (b.g % 40)), 'Guest', 'SERVED', l.sub, 0, l.sub,
         true, b.created_at - interval '40 minutes', b.created_at, dk, l.items, 'DONE', md5('s' || dk || b.g)
  FROM day_bills b JOIN day_lines l USING (g)
  WHERE b.type = 'FOOD' AND b.r2 < 0.25;

  INSERT INTO kitchen_tickets (source, source_id, ref, table_label, customer_name, items, status, created_at, updated_at, ready_at, done_at, date_key)
  SELECT 'qr', q.public_ref, q.order_no, q.table_no, 'Guest',
         (SELECT jsonb_agg(jsonb_build_object('name', e->>'itemName', 'kind', 'food', 'qty', (e->>'qty')::int, 'note', '')) FROM jsonb_array_elements(q.items) e),
         'DONE', q.created_at, q.updated_at, q.created_at + interval '20 minutes', q.updated_at, dk
  FROM qr_orders q WHERE q.date_key = dk AND q.order_no LIKE 'QR-%' AND NOT EXISTS (SELECT 1 FROM kitchen_tickets k WHERE k.source = 'qr' AND k.source_id = q.public_ref);

  RETURN QUERY SELECT
    (SELECT count(*)::int FROM day_bills WHERE type = 'FOOD'),
    (SELECT count(*)::int FROM day_bills WHERE type = 'ALCOHOL'),
    (SELECT count(*)::int FROM day_bills WHERE type = 'CAFE'),
    (SELECT count(*)::int FROM qr_orders WHERE date_key = dk);
END $$;
