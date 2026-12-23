-- AgriMind Multi-Tenant v2 — Migration 001: Roles & Core Schema
-- Enforces tenant_id NOT NULL + composite foreign keys across all private tables.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agrimind_app') THEN
    CREATE ROLE agrimind_app LOGIN PASSWORD 'agrimind_v2_app_dev' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agrimind_worker') THEN
    CREATE ROLE agrimind_worker LOGIN PASSWORD 'agrimind_v2_worker_dev' NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 1. Tenants & Memberships
CREATE TABLE IF NOT EXISTS tenants (
  tenant_id TEXT PRIMARY KEY,
  owner_user_id INTEGER UNIQUE NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'REVOKED')),
  perm_version INTEGER NOT NULL DEFAULT 1,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS memberships (
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'OWNER',
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  perm_version INTEGER NOT NULL DEFAULT 1,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);

-- 2. Farms, Zones, Crop Profiles & Crop Cycles
CREATE TABLE IF NOT EXISTS farms (
  farm_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, farm_id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS zones (
  zone_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  farm_id UUID NOT NULL,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, zone_id),
  UNIQUE (tenant_id, farm_id, name),
  FOREIGN KEY (tenant_id, farm_id) REFERENCES farms(tenant_id, farm_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS crop_profiles (
  profile_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  farm_id UUID NOT NULL,
  zone_id UUID NOT NULL,
  crop_name TEXT NOT NULL,
  stage TEXT NOT NULL,
  soil_min DOUBLE PRECISION NOT NULL,
  soil_max DOUBLE PRECISION NOT NULL,
  air_temp_min DOUBLE PRECISION NOT NULL,
  air_temp_max DOUBLE PRECISION NOT NULL,
  air_hum_min DOUBLE PRECISION NOT NULL,
  air_hum_max DOUBLE PRECISION NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_to TIMESTAMPTZ,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (soil_min < soil_max AND air_temp_min < air_temp_max AND air_hum_min < air_hum_max),
  UNIQUE (tenant_id, profile_id),
  UNIQUE (tenant_id, zone_id, version),
  FOREIGN KEY (tenant_id, zone_id) REFERENCES zones(tenant_id, zone_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, farm_id) REFERENCES farms(tenant_id, farm_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS crop_cycles (
  cycle_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  farm_id UUID NOT NULL,
  zone_id UUID NOT NULL,
  profile_id UUID,
  crop_name TEXT NOT NULL,
  stage TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED', 'CANCELLED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, zone_id) REFERENCES zones(tenant_id, zone_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, farm_id) REFERENCES farms(tenant_id, farm_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, profile_id) REFERENCES crop_profiles(tenant_id, profile_id) ON DELETE SET NULL
);

-- 3. Devices, Bindings, Multi-Zone Links, Mappings & Credentials
CREATE TABLE IF NOT EXISTS devices (
  device_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  farm_id UUID NOT NULL,
  zone_id UUID,
  display_code TEXT NOT NULL,
  name TEXT NOT NULL,
  device_type TEXT NOT NULL DEFAULT 'SOIL' CHECK (device_type IN ('SOIL', 'WEATHER', 'PUMP', 'PH', 'TANK', 'SUN', 'CUSTOM')),
  sample_interval_sec INTEGER NOT NULL DEFAULT 1 CHECK (sample_interval_sec >= 1 AND sample_interval_sec <= 3600),
  protocol TEXT NOT NULL DEFAULT 'https' CHECK (protocol IN ('https', 'mqtt')),
  environment TEXT NOT NULL DEFAULT 'live' CHECK (environment IN ('live', 'test', 'sim')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'DECOMMISSIONED')),
  binding_version INTEGER NOT NULL DEFAULT 1,
  mapping_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, device_id),
  UNIQUE (tenant_id, farm_id, display_code),
  FOREIGN KEY (tenant_id, farm_id) REFERENCES farms(tenant_id, farm_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, zone_id) REFERENCES zones(tenant_id, zone_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS device_bindings (
  binding_id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  device_id UUID NOT NULL,
  farm_id UUID NOT NULL,
  zone_id UUID,
  version INTEGER NOT NULL,
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_to TIMESTAMPTZ,
  UNIQUE (tenant_id, device_id, version),
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  FOREIGN KEY (tenant_id, device_id) REFERENCES devices(tenant_id, device_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, farm_id) REFERENCES farms(tenant_id, farm_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, zone_id) REFERENCES zones(tenant_id, zone_id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_device_bindings_one_active
  ON device_bindings (tenant_id, device_id)
  WHERE effective_to IS NULL;

CREATE TABLE IF NOT EXISTS device_zone_links (
  tenant_id TEXT NOT NULL,
  device_id UUID NOT NULL,
  zone_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, device_id, zone_id),
  FOREIGN KEY (tenant_id, device_id) REFERENCES devices(tenant_id, device_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, zone_id) REFERENCES zones(tenant_id, zone_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS metric_mappings (
  mapping_id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  device_id UUID NOT NULL,
  version INTEGER NOT NULL,
  mapping_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  units_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, device_id, version),
  FOREIGN KEY (tenant_id, device_id) REFERENCES devices(tenant_id, device_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS device_credentials (
  credential_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  device_id UUID NOT NULL,
  transport TEXT NOT NULL DEFAULT 'https' CHECK (transport IN ('https', 'mqtt')),
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  mqtt_username TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED', 'EXPIRED')),
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, device_id) REFERENCES devices(tenant_id, device_id) ON DELETE CASCADE
);

-- 4. Durable Ingestion: Receipts, Raw Telemetry & Transactional Outbox
CREATE TABLE IF NOT EXISTS ingest_receipts (
  receipt_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('live', 'test', 'sim')),
  device_id UUID NOT NULL,
  boot_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  event_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  transport TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACCEPTED',
  event_time TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, source, device_id, boot_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_receipts_device_time
  ON ingest_receipts (tenant_id, device_id, received_at DESC);

CREATE TABLE IF NOT EXISTS telemetry_raw (
  id BIGSERIAL PRIMARY KEY,
  event_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  farm_id UUID NOT NULL,
  zone_id UUID,
  device_id UUID NOT NULL,
  binding_version INTEGER NOT NULL,
  mapping_version INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('live', 'test', 'sim')),
  transport TEXT NOT NULL,
  boot_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  event_time TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  metrics_json JSONB NOT NULL,
  raw_json JSONB,
  quality TEXT NOT NULL DEFAULT 'valid' CHECK (quality IN ('valid', 'suspect', 'conflict')),
  UNIQUE (tenant_id, source, device_id, boot_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_raw_tenant_source_device_time
  ON telemetry_raw (tenant_id, source, device_id, event_time DESC);

CREATE TABLE IF NOT EXISTS outbox (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  partition_key TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PUBLISHED', 'DEAD_LETTER')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending
  ON outbox (status, next_retry_at, id)
  WHERE status = 'PENDING';

-- 5. Read Models: Latest, Windows, Alerts, Forecasts
CREATE TABLE IF NOT EXISTS latest_telemetry (
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('live', 'test', 'sim')),
  device_id UUID NOT NULL,
  farm_id UUID NOT NULL,
  zone_id UUID,
  event_id TEXT NOT NULL,
  event_time TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  metrics_json JSONB NOT NULL,
  seq INTEGER NOT NULL,
  boot_id TEXT NOT NULL,
  transport TEXT NOT NULL,
  quality TEXT NOT NULL DEFAULT 'valid',
  cursor_seq BIGSERIAL,
  PRIMARY KEY (tenant_id, source, device_id)
);

CREATE INDEX IF NOT EXISTS idx_latest_tenant_cursor
  ON latest_telemetry (tenant_id, cursor_seq DESC);

CREATE TABLE IF NOT EXISTS telemetry_windows (
  id BIGSERIAL PRIMARY KEY,
  window_key TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  farm_id UUID NOT NULL,
  zone_id UUID,
  device_id UUID,
  source TEXT NOT NULL CHECK (source IN ('live', 'test', 'sim')),
  window_type TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL,
  crop_profile_version INTEGER,
  record_count INTEGER NOT NULL DEFAULT 0,
  metrics_json JSONB NOT NULL,
  anomalies_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_windows_tenant_zone_time
  ON telemetry_windows (tenant_id, source, window_type, window_end DESC);

CREATE TABLE IF NOT EXISTS alerts (
  alert_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dedup_key TEXT NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  farm_id UUID NOT NULL,
  zone_id UUID,
  device_id UUID,
  source TEXT NOT NULL DEFAULT 'live' CHECK (source IN ('live', 'test', 'sim')),
  signal_type TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACKED', 'CLOSED')),
  title TEXT NOT NULL,
  message_vi TEXT NOT NULL,
  evidence_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  sample_count INTEGER NOT NULL DEFAULT 1,
  started_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ,
  ack_by INTEGER,
  ack_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_alerts_one_open_per_key
  ON alerts (tenant_id, dedup_key)
  WHERE status = 'OPEN';

CREATE INDEX IF NOT EXISTS idx_alerts_tenant_time
  ON alerts (tenant_id, source, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS forecasts (
  forecast_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  farm_id UUID NOT NULL,
  zone_id UUID,
  device_id UUID,
  source TEXT NOT NULL DEFAULT 'live',
  model_name TEXT NOT NULL DEFAULT 'rule_baseline',
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 6. Operations, AI, RAG & Audit
CREATE TABLE IF NOT EXISTS plans (
  plan_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  farm_id UUID,
  zone_id UUID,
  source TEXT NOT NULL DEFAULT 'live',
  status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
  water_amount_liters DOUBLE PRECISION NOT NULL DEFAULT 0,
  priority TEXT NOT NULL DEFAULT 'MEDIUM',
  suggested_time TEXT,
  reasoning_summary TEXT NOT NULL DEFAULT '',
  evidence_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  decided_by INTEGER,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  farm_id UUID,
  zone_id UUID,
  device_id UUID,
  source TEXT NOT NULL DEFAULT 'live',
  issue_type TEXT NOT NULL DEFAULT 'MAINTENANCE',
  severity TEXT NOT NULL DEFAULT 'WARNING',
  description TEXT NOT NULL,
  assigned_to TEXT NOT NULL DEFAULT 'Chủ trang trại',
  status TEXT NOT NULL DEFAULT 'OPEN',
  verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_runs (
  run_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  farm_id UUID,
  zone_id UUID,
  user_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',
  prompt TEXT NOT NULL,
  response_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS chat_sessions (
  session_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  farm_id UUID,
  messages_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS documents (
  doc_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'PRIVATE_DOC',
  crop_tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  uploaded_by TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chunks (
  chunk_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  section TEXT NOT NULL,
  content TEXT NOT NULL,
  FOREIGN KEY (doc_id) REFERENCES documents(doc_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS notifications (
  notification_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  user_id INTEGER,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_events (
  audit_id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_user_id INTEGER,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  status TEXT NOT NULL DEFAULT 'OK',
  reason_code TEXT,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Quarantine table for unowned / malformed / conflicted events (worker/ops only, never exposed to tenants)
CREATE TABLE IF NOT EXISTS rejected_events (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT,
  device_id TEXT,
  transport TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  detail TEXT,
  payload_preview TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS consumer_offsets (
  consumer_group TEXT NOT NULL,
  topic TEXT NOT NULL,
  partition_id INTEGER NOT NULL,
  last_offset BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer_group, topic, partition_id)
);

INSERT INTO schema_migrations (version) VALUES ('001_roles_and_schema') ON CONFLICT DO NOTHING;
