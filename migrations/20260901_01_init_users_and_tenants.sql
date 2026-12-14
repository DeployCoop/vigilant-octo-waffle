-- 20260901_01_init_users_and_tenants
-- Initial schema: tenants and users. Previously this migration existed
-- only as a hardcoded record in the migrate studio; it is now a real
-- file executed against the cluster's Postgres.
-- users.email is CITEXT (case-insensitive); stock Postgres does not ship
-- the type enabled, so create the extension first (audit M8). Idempotent
-- on fresh databases. NOTE: databases where this migration already ran
-- (or was recorded as applied) will not re-run it — run
--   CREATE EXTENSION IF NOT EXISTS citext;
-- manually there once if the extension is missing.
CREATE EXTENSION IF NOT EXISTS citext;
CREATE TABLE IF NOT EXISTS tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants (id),
  email CITEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_tenant_id ON users (tenant_id);
