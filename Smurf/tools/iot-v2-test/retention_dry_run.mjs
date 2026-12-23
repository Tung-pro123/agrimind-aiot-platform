/**
 * PR22 · Count-Only Data Retention Dry-Run (Strictly Read-Only — ZERO DELETEs!).
 *
 * Audits row counts across age buckets (<7d, 7-30d, 30-90d, >90d) so operators can
 * review exact data volume before approving any formal retention/purge schedule.
 * Auto-purge remains DISABLED per PR22 policy.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";
const OUT_DIR = path.resolve(__dirname, process.env.RETENTION_OUT_DIR || "../../../docs/testing/iot-v2/pr22");
const OUT_FILE = process.env.RETENTION_OUT_FILE || "retention_dry_run.json";
fs.mkdirSync(OUT_DIR, { recursive: true });

function bucketQuery(table, tsCol) {
  const sql = `
    SELECT json_build_object(
      'table', '${table}',
      'timestampColumn', '${tsCol}',
      'total', COUNT(*),
      'lt7d', COUNT(*) FILTER (WHERE ${tsCol} >= now() - interval '7 days'),
      'd7_to_30d', COUNT(*) FILTER (WHERE ${tsCol} < now() - interval '7 days' AND ${tsCol} >= now() - interval '30 days'),
      'd30_to_90d', COUNT(*) FILTER (WHERE ${tsCol} < now() - interval '30 days' AND ${tsCol} >= now() - interval '90 days'),
      'gt90d', COUNT(*) FILTER (WHERE ${tsCol} < now() - interval '90 days')
    )::text
    FROM ${table};
  `;
  const raw = execFileSync(
    "docker",
    ["exec", PG_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c", sql],
    { encoding: "utf8" },
  ).trim();
  return JSON.parse(raw);
}

const tables = [
  ["telemetry_raw", "received_at"],
  ["ingest_receipts", "received_at"],
  ["outbox", "created_at"],
  ["telemetry_windows", "window_end"],
  ["alerts", "last_seen_at"],
  ["rejected_events", "created_at"],
  ["audit_events", "created_at"],
];

const report = {
  pr: "PR22",
  mode: "DRY_RUN_COUNT_ONLY_READ_ONLY",
  autoPurgeEnabled: false,
  note: "No rows deleted. Retention policy requires formal approval before enabling scheduled deletion.",
  tables: tables.map(([t, col]) => bucketQuery(t, col)),
  recordedAt: new Date().toISOString(),
};

fs.writeFileSync(path.join(OUT_DIR, OUT_FILE), JSON.stringify(report, null, 2));
console.log("✓ [Retention Dry-Run (Count-Only)] PASS:\n", JSON.stringify(report, null, 2));
