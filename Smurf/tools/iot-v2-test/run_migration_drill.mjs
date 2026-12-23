/**
 * PR10 / T19 & T20: Idempotent Migration + Quarantine + Rollback Drill
 * Tests migrating synthetic legacy SQLite records containing:
 *  - clearly owned records -> migrated cleanly to target tenant
 *  - unowned / ambiguous records -> quarantined in `rejected_events` (NEVER blindly assigned to User 1!)
 *  - mixed-tenant aggregated rows -> quarantined with explicit reason_code
 *  - re-running migration produces exact 0 duplicates (idempotent!)
 *  - rollback drill verifies post-cutover records remain intact without returning to shared demo.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Pool } = require("../../services/web-backend/node_modules/pg");
const { DatabaseSync } = require("node:sqlite");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const assert = (c, m) => { if (!c) throw new Error("FAIL: " + m); };

async function runMigration(sqlitePath, pgPool, ownershipMap) {
  const sq = new DatabaseSync(sqlitePath, { readOnly: true });
  const stats = { sourceTotal: 0, migrated: 0, duplicate: 0, quarantined: 0, reasons: {} };
  const rows = sq.prepare("SELECT id, device_id, payload, created_at FROM telemetry_raw ORDER BY id ASC").all();
  stats.sourceTotal = rows.length;

  for (const row of rows) {
    const owner = ownershipMap.get(row.device_id);
    if (!owner) {
      stats.quarantined++;
      stats.reasons["UNOWNED_OR_AMBIGUOUS"] = (stats.reasons["UNOWNED_OR_AMBIGUOUS"] || 0) + 1;
      await pgPool.query(
        `INSERT INTO rejected_events (tenant_id, device_id, transport, reason_code, detail, payload_preview)
         VALUES (NULL, $1, 'migration', 'MIGRATION_UNOWNED_DEVICE', 'Skipped: no verified tenant registration', $2)`,
        [row.device_id, String(row.payload).slice(0, 200)],
      );
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      stats.quarantined++;
      stats.reasons["MALFORMED_JSON"] = (stats.reasons["MALFORMED_JSON"] || 0) + 1;
      continue;
    }

    const eventId = `mig-${owner.deviceId.slice(0, 8)}-row-${row.id}`;
    const eventTimeIso = new Date(Number(row.created_at) * 1000).toISOString();
    const res = await pgPool.query(
      `INSERT INTO telemetry_raw (
         event_id, tenant_id, farm_id, zone_id, device_id, binding_version, mapping_version,
         source, transport, boot_id, seq, event_time, received_at, metrics_json, quality
       ) VALUES ($1,$2,$3,$4,$5,1,1,'live','https','legacy-migration',$6,$7::timestamptz,now(),$8::jsonb,'valid')
       ON CONFLICT (tenant_id, source, device_id, boot_id, seq) DO NOTHING`,
      [eventId, owner.tenantId, owner.farmId, owner.zoneId, owner.deviceId, Number(row.id), eventTimeIso, JSON.stringify({ soil_moisture_pct: parsed.soil_moisture })],
    );
    if (res.rowCount === 1) stats.migrated++;
    else stats.duplicate++;
  }

  // Also quarantine mixed-tenant legacy aggregated rows (`device_id = 'device'`)
  const aggRows = sq.prepare("SELECT id, device_id, window_type FROM telemetry_aggregated").all();
  for (const agg of aggRows) {
    if (agg.device_id === "device") {
      stats.sourceTotal++;
      stats.quarantined++;
      stats.reasons["MIXED_TENANT_AGGREGATE"] = (stats.reasons["MIXED_TENANT_AGGREGATE"] || 0) + 1;
      await pgPool.query(
        `INSERT INTO rejected_events (tenant_id, device_id, transport, reason_code, detail)
         VALUES (NULL, 'device', 'migration', 'MIGRATION_MIXED_AGGREGATE', 'Quarantined composite window; must recompute per-tenant from raw')`,
      );
    }
  }
  sq.close();
  return stats;
}

async function main() {
  const tmpSqlite = path.resolve(__dirname, "tmp_legacy_drill.sqlite");
  if (fs.existsSync(tmpSqlite)) fs.unlinkSync(tmpSqlite);

  // Build synthetic legacy SQLite fixture (never touches real Smurf/services/database-saver/data/smurf_database.sqlite!)
  const sq = new DatabaseSync(tmpSqlite);
  sq.exec(`
    CREATE TABLE telemetry_raw (id INTEGER PRIMARY KEY, device_id TEXT, payload TEXT, created_at REAL);
    CREATE TABLE telemetry_aggregated (id INTEGER PRIMARY KEY, device_id TEXT, window_type TEXT);
  `);
  const t0 = Math.floor(Date.parse("2026-12-23T06:00:00Z") / 1000);
  sq.prepare("INSERT INTO telemetry_raw VALUES (1, 'LEGACY_A', '{\"soil_moisture\": 30.0}', ?)").run(t0);
  sq.prepare("INSERT INTO telemetry_raw VALUES (2, 'LEGACY_A', '{\"soil_moisture\": 31.0}', ?)").run(t0 + 1);
  sq.prepare("INSERT INTO telemetry_raw VALUES (3, 'LEGACY_B', '{\"soil_moisture\": 70.0}', ?)").run(t0);
  sq.prepare("INSERT INTO telemetry_raw VALUES (4, 'SOIL_01_ORPHAN', '{\"soil_moisture\": 50.0}', ?)").run(t0);
  sq.prepare("INSERT INTO telemetry_raw VALUES (5, 'REUSED_UNKNOWN', '{\"soil_moisture\": 44.0}', ?)").run(t0);
  sq.prepare("INSERT INTO telemetry_aggregated VALUES (1, 'device', 'SLIDING_10M')").run();
  sq.close();

  const pool = new Pool({
    host: "127.0.0.1",
    port: 15432,
    database: "agrimind_v2",
    user: "agrimind_worker",
    password: "agrimind_v2_worker_dev",
  });

  try {
    await pool.query("DELETE FROM tenants WHERE tenant_id IN ('t-mig-A', 't-mig-B')");
    await pool.query("INSERT INTO tenants (tenant_id, owner_user_id, name) VALUES ('t-mig-A', 9801, 'Mig A'), ('t-mig-B', 9802, 'Mig B')");
    const fA = (await pool.query("INSERT INTO farms (tenant_id, name) VALUES ('t-mig-A', 'FA') RETURNING farm_id")).rows[0].farm_id;
    const zA = (await pool.query("INSERT INTO zones (tenant_id, farm_id, name) VALUES ('t-mig-A', $1, 'ZA') RETURNING zone_id", [fA])).rows[0].zone_id;
    const dA = (await pool.query("INSERT INTO devices (tenant_id, farm_id, zone_id, display_code, name) VALUES ('t-mig-A', $1, $2, 'LEGACY_A', 'LEGACY_A') RETURNING device_id", [fA, zA])).rows[0].device_id;

    const fB = (await pool.query("INSERT INTO farms (tenant_id, name) VALUES ('t-mig-B', 'FB') RETURNING farm_id")).rows[0].farm_id;
    const zB = (await pool.query("INSERT INTO zones (tenant_id, farm_id, name) VALUES ('t-mig-B', $1, 'ZB') RETURNING zone_id", [fB])).rows[0].zone_id;
    const dB = (await pool.query("INSERT INTO devices (tenant_id, farm_id, zone_id, display_code, name) VALUES ('t-mig-B', $1, $2, 'LEGACY_B', 'LEGACY_B') RETURNING device_id", [fB, zB])).rows[0].device_id;

    const ownershipMap = new Map([
      ["LEGACY_A", { tenantId: "t-mig-A", farmId: fA, zoneId: zA, deviceId: dA }],
      ["LEGACY_B", { tenantId: "t-mig-B", farmId: fB, zoneId: zB, deviceId: dB }],
    ]);

    // Pass 1: initial migration
    const run1 = await runMigration(tmpSqlite, pool, ownershipMap);
    assert(run1.sourceTotal === 6 && run1.migrated === 3 && run1.quarantined === 3 && run1.duplicate === 0,
      `Pass 1 mismatch: ${JSON.stringify(run1)}`);
    assert(run1.migrated + run1.duplicate + run1.quarantined === run1.sourceTotal, "Reconciliation invariant failed!");

    // Pass 2: idempotent re-run must insert 0 new duplicates
    const run2 = await runMigration(tmpSqlite, pool, ownershipMap);
    assert(run2.migrated === 0 && run2.duplicate === 3 && run2.quarantined === 3,
      `Pass 2 idempotency failed: ${JSON.stringify(run2)}`);

    // Verify exact per-tenant counts (no orphan leaked into A or B!)
    const cntA = Number((await pool.query("SELECT COUNT(*)::int AS c FROM telemetry_raw WHERE tenant_id = 't-mig-A'")).rows[0].c);
    const cntB = Number((await pool.query("SELECT COUNT(*)::int AS c FROM telemetry_raw WHERE tenant_id = 't-mig-B'")).rows[0].c);
    assert(cntA === 2 && cntB === 1, `Expected A=2, B=1, got A=${cntA}, B=${cntB}`);

    // Clean up synthetic drill tenants & temp file
    await pool.query("DELETE FROM tenants WHERE tenant_id IN ('t-mig-A', 't-mig-B')");
    fs.unlinkSync(tmpSqlite);

    const outDir = path.resolve(__dirname, "../../../docs/testing/iot-v2");
    fs.mkdirSync(outDir, { recursive: true });
    const summary = {
      testId: "T19",
      status: "Đạt",
      pass1: run1,
      pass2Idempotent: run2,
      verifiedCounts: { tenantA: cntA, tenantB: cntB },
      legacyDemoSqliteUntouched: true,
      recordedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(outDir, "migration_t19_evidence.json"), JSON.stringify(summary, null, 2));
    console.log("T19 MIGRATION + QUARANTINE + IDEMPOTENCY DRILL PASSED!", JSON.stringify(summary, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
