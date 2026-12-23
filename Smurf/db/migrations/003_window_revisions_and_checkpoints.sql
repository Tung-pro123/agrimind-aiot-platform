-- AgriMind Multi-Tenant v2 — Migration 003: Window Revisions, Binding Metadata & Stream Checkpoints (PR11/PR12/PR14)

ALTER TABLE telemetry_windows
  ADD COLUMN IF NOT EXISTS binding_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS is_partial BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS stream_checkpoints (
  consumer_group TEXT NOT NULL,
  topic TEXT NOT NULL,
  partition_id INTEGER NOT NULL,
  last_offset BIGINT NOT NULL,
  state_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer_group, topic, partition_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON stream_checkpoints TO agrimind_worker;

INSERT INTO schema_migrations (version) VALUES ('003_window_revisions_and_checkpoints') ON CONFLICT DO NOTHING;
