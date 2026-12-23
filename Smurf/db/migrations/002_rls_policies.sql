-- AgriMind Multi-Tenant v2 — Migration 002: Row-Level Security (RLS) & Role Grants
-- agrimind_app has NOBYPASSRLS and does NOT own any table.
-- Without SET LOCAL app.tenant_id = '<tenant>', every query returns 0 rows / rejects writes.

DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
    'tenants',
    'memberships',
    'farms',
    'zones',
    'crop_profiles',
    'crop_cycles',
    'devices',
    'device_bindings',
    'device_zone_links',
    'metric_mappings',
    'device_credentials',
    'ingest_receipts',
    'telemetry_raw',
    'outbox',
    'latest_telemetry',
    'telemetry_windows',
    'alerts',
    'forecasts',
    'plans',
    'tasks',
    'agent_runs',
    'chat_sessions',
    'documents',
    'chunks',
    'notifications',
    'audit_events'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
       USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))
       WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      tbl
    );
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA public TO agrimind_app, agrimind_worker;

-- agrimind_app: strictly tenant-scoped web operations (no access to rejected_events or consumer_offsets)
GRANT SELECT, INSERT, UPDATE, DELETE ON
  tenants, memberships, farms, zones, crop_profiles, crop_cycles,
  devices, device_bindings, device_zone_links, metric_mappings, device_credentials,
  ingest_receipts, telemetry_raw, outbox, latest_telemetry, telemetry_windows,
  alerts, forecasts, plans, tasks, agent_runs, chat_sessions,
  documents, chunks, notifications, audit_events
TO agrimind_app;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO agrimind_app;

-- agrimind_worker: cross-tenant background workers (outbox relay, ingest auth lookup, stream engine, derived saver)
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO agrimind_worker;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO agrimind_worker;

INSERT INTO schema_migrations (version) VALUES ('002_rls_policies') ON CONFLICT DO NOTHING;
