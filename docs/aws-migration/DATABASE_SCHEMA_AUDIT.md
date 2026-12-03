# Database schema audit

_From `pos/aws/db/migrations` 001–004, 006–011 (005 is Supabase-only), read back from a PostgreSQL 16 database built by the `migrate` job on 30 Nov 2026. 21 application tables + `schema_migrations`; 22 PKs, 14 FKs, 21 CHECK constraints, 1 UNIQUE constraint, 63 indexes; extensions `pgcrypto`, `pg_trgm`, `pg_stat_statements` (+ `plpgsql`)._

## Tables

| Table | Cols | PK | Purpose | `pos_app` privileges |
|---|---|---|---|---|
| `users` | 12 | `uid` | Staff accounts; role CHECK (admin, manager, owner, billing, kitchen, cafe_billing), status CHECK | S I U D |
| `user_credentials` | 4 | `uid` | Werkzeug password hashes, separate from `users`; read only by login | S I U D |
| `categories` | 10 | `id` | Menu categories per kind (food/alcohol/cafe) | S I U D |
| `catalog` | 19 | `id` | Menu items, prices (numeric rupees), stock, photo path | S I U D |
| `restaurant_tables` | 9 | `id` | Tables, QR tokens, open session | S I U D |
| `table_sessions` | 15 | `id` | Open/closed table tabs | S I U D |
| `bills` | 27 | `id` | **Issued bills, immutable**: `bill_no` unique per series (FOOD/ALC/CAFE), money numeric(10,2), items jsonb, retry key `client_ref` | **S I only** |
| `bill_voids` | 8 | `bill_id` | Cancellations (one per bill), append-only | **S I only** |
| `counters` | 4 | `name` | Gap-free bill/order numbering (locked `FOR UPDATE` in a serializable transaction) | S I U D |
| `qr_orders` | 22 | `public_ref` | Guest QR orders, status, kitchen status, retry key | S I U D |
| `kitchen_tickets` | 16 | `id` | Kitchen display tickets; one per source order (unique `source, source_id`) | S I U D |
| `audit_log` | 11 | `id` (identity) | Who did what, append-only | **S I only** (+ sequence USAGE/SELECT) |
| `auth_throttle` | 3 | `ip_hash` | Sign-in lockout counters (shared by every task) | S I U D |
| `app_config` | 3 | `id` | Key/value settings | S I U D |
| `stats_rolling`, `stats_daily` | 8, 11 | `id`, `date_key` | Dashboard rollups (legacy) | S I U D |
| `stats_day_cache` | 7 | `date_key` | Closed-day summaries (010), invalidated by voids | S I U D |
| `website_orders` | 26 | `id` | Website pre-orders, all money in integer paise (phase 2) | S I U D |
| `website_order_idempotency` | 8 | `key` | Website order idempotency ledger | S I U D |
| `website_payments` | 7 | `marker_id` | Razorpay webhook markers, write-once | **S I only** |
| `ws_connections` | 5 | `connection_id` | Old API Gateway WebSocket registry; unused by the self-hosted/ECS server | S I U D |
| `schema_migrations` | 2 | `name` | Applied migrations + `seed:menu-card` marker | S I U D (see finding 1) |

## Foreign keys (14)

`user_credentials.uid → users` (ON DELETE CASCADE) · `catalog.category_id → categories` · `restaurant_tables.open_session_id → table_sessions` · `table_sessions.table_id → restaurant_tables` · `table_sessions.opened_by_uid → users` · `bills.created_by_uid → users` · `bills.table_id → restaurant_tables` · `bills.table_session_id → table_sessions` · `qr_orders.table_id → restaurant_tables` · `qr_orders.table_session_id → table_sessions` · `audit_log.actor_uid → users` · `kitchen_tickets.accepted_by_uid → users` · `ws_connections.uid → users` · `bill_voids.bill_id → bills`.

All referencing columns used in joins are indexed (008 added the two missing session indexes, partial `WHERE … IS NOT NULL`). Not indexed: `bills.created_by_uid`, `bills.table_id`, `qr_orders.table_id` alone (covered by `qr_orders_table_datekey_created_idx` leading column), `audit_log.actor_uid`, `kitchen_tickets.accepted_by_uid`, `table_sessions.opened_by_uid`: these reference `users`/tables, which are never deleted (deactivated instead), so the missing index costs nothing on writes and only matters for per-user reports.

## Indexes (63) by table

| Table | Indexes (beyond the PK) |
|---|---|
| `bills` | unique `bill_no`; unique partial `client_ref`; `created_at DESC`; `(date_key, created_at DESC)`; `(type, created_at DESC)`; `(type, date_key, created_at DESC)`; GIN `search_tokens`; GIN trigram on phone digits (009, partial); partial `table_session_id` (008) |
| `qr_orders` | unique `order_no`; unique partial `client_ref` (011); `(date_key, created_at DESC)`; `(status, created_at DESC)`; `(table_id, date_key, created_at DESC)`; partial `table_session_id` (008) |
| `catalog` | `(kind, status, category_sort, name_lower)`; `(status, category_id, name_lower)`; `name_lower` |
| `categories` | unique partial `(kind, name_lower) WHERE status='active'`; `(kind, status, sort_order)` |
| `kitchen_tickets` | unique `(source, source_id)`; `(date_key, created_at)`; `(status, created_at)` |
| `website_orders` | unique `ref`; unique partial `idempotency_key`; `(date_key, created_at DESC)`; `(status, created_at DESC)`; expression `payment->>'providerOrderId'` |
| `audit_log` | `(action, created_at DESC)`; `(entity_type, created_at DESC)`; `created_at DESC`; unique partial `source_doc_id` |
| `users` | unique `username_lower`; unique `cognito_sub`; `(role, status)` |
| others | `restaurant_tables` unique `table_no`, unique `qr_token`; `table_sessions (table_id, status)`; `user_credentials username_lower`; `bill_voids date_key`; `ws_connections channel` |

`CREATE INDEX CONCURRENTLY` is used in 008/009, which is why migrations run one `psql -f` per file without a wrapping transaction; the migrate job verifies afterwards that no index is INVALID.

## Grants (the immutability guarantee)

`002_privileges.sql` grants S/I/U/D on all tables and USAGE/SELECT on sequences to `pos_app`, then **revokes UPDATE and DELETE on `bills`, `audit_log`, `website_payments`**; `004` does the same for `bill_voids` and asserts it. The app never takes row locks on those tables (locking needs UPDATE). The server refuses to start as a superuser or BYPASSRLS role. On AWS, tables are owned by the RDS master user (migrations run in the one-off task), so `pos_app` cannot ALTER them or re-grant itself.

## Findings

1. **`pos_app` can modify `schema_migrations`** (it exists before 002 grants ALL TABLES; identical on the VPS kit). Low risk (the app never touches it) but it is the migration ledger. Recommendation: a new migration `REVOKE ALL ON schema_migrations FROM pos_app` applied to every environment (not done here to keep VPS/AWS parity and because migrations are not owned by this review).
2. `ws_connections` is dead on this server (in-process hub + pg fan-out replace it). Harmless; drop only in a later cleanup migration.
3. Money: `bills`/`catalog`/`qr_orders`/`bill_voids` use numeric(10,2) rupees; `website_*` use integer paise. `db-verify` sums both in paise exactly (`round(x*100)`).
4. `REALTIME_FANOUT=pg` needs no schema: `LISTEN/NOTIFY` requires no privilege, and no table was added.
