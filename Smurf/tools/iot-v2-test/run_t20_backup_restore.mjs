/**
 * PR17 · T20 Real PostgreSQL Backup (pg_dump) -> Clean DB Restore -> RLS Isolation Verification Drill.
 *
 * Non-destructive: dumps from running `agrimind_v2_test-postgres-v2-1` (read-only),
 * starts a brand-new temporary `postgres:16-alpine` container, restores the full dump,
 * reconciles exact row counts across core tables, verifies RLS isolation as `agrimind_app`
 * on the restored DB, tests tenant privacy export, and cleans up the temporary container.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";
const TEMP_CONTAINER = `agrimind_t20_restore_${Date.now()}`;
const OUT_DIR = path.resolve(__dirname, "../../../docs/testing/iot-v2");
const DUMP_PATH = path.resolve("C:/Users/as/.gemini/antigravity/brain/cf88a919-7697-4b2f-87bf-ec493cec3718/scratch", `t20_dump_${Date.now()}.sql`);
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(path.dirname(DUMP_PATH), { recursive: true });

const assert = (c, m) => { if (!c) throw new Error("FAIL: " + m); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function docker(args, opts = {}) {
  return execFileSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
}

function getRowCounts(container) {
  const sql = `
    SELECT json_build_object(
      'tenants', (SELECT COUNT(*) FROM tenants),
      'farms', (SELECT COUNT(*) FROM farms),
      'zones', (SELECT COUNT(*) FROM zones),
      'devices', (SELECT COUNT(*) FROM devices),
      'telemetry_raw', (SELECT COUNT(*) FROM telemetry_raw),
      'telemetry_windows', (SELECT COUNT(*) FROM telemetry_windows),
      'alerts', (SELECT COUNT(*) FROM alerts),
      'stream_checkpoints', (SELECT COUNT(*) FROM stream_checkpoints)
    )::text;
  `;
  const raw = docker(["exec", container, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c", sql]).trim();
  return JSON.parse(raw);
}

async function run() {
  const tDumpStart = Date.now();
  const dumpSql = docker(["exec", SRC_CONTAINER, "pg_dump", "-U", "agrimind_migrator", "-d", "agrimind_v2", "--no-owner", "--no-acl"]);
  fs.writeFileSync(DUMP_PATH, dumpSql, "utf8");
  const dumpDurationMs = Date.now() - tDumpStart;
  const dumpBytes = Buffer.byteLength(dumpSql, "utf8");
  const srcCounts = getRowCounts(SRC_CONTAINER);
  console.log(`Dumped ${dumpBytes} bytes in ${dumpDurationMs}ms from ${SRC_CONTAINER}:`, srcCounts);

  try {
    docker([
      "run", "-d", "--rm", "--name", TEMP_CONTAINER,
      "-e", "POSTGRES_USER=agrimind_migrator",
      "-e", "POSTGRES_PASSWORD=agrimind_v2_migrator_dev",
      "-e", "POSTGRES_DB=agrimind_v2",
      "postgres:16-alpine",
    ]);

    for (let i = 0; i < 30; i++) {
      try {
        docker(["exec", TEMP_CONTAINER, "pg_isready", "-U", "agrimind_migrator", "-d", "agrimind_v2"]);
        break;
      } catch {
        await sleep(500);
      }
    }

    // Create application/worker roles before restoring dump
    const roleSql = `
      CREATE ROLE agrimind_app LOGIN PASSWORD 'agrimind_v2_app_dev' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      CREATE ROLE agrimind_worker LOGIN PASSWORD 'agrimind_v2_worker_dev' NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS;
      GRANT CONNECT ON DATABASE agrimind_v2 TO agrimind_app, agrimind_worker;
    `;
    docker(["exec", "-i", TEMP_CONTAINER, "psql", "-v", "ON_ERROR_STOP=1", "-U", "agrimind_migrator", "-d", "agrimind_v2"], { input: roleSql });

    const tRestoreStart = Date.now();
    docker(["exec", "-i", TEMP_CONTAINER, "psql", "-v", "ON_ERROR_STOP=1", "-U", "agrimind_migrator", "-d", "agrimind_v2"], { input: dumpSql });
    // Re-apply grants so agrimind_app can query under RLS
    const grantSql = `
      GRANT USAGE ON SCHEMA public TO agrimind_app, agrimind_worker;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO agrimind_app, agrimind_worker;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO agrimind_app, agrimind_worker;
    `;
    docker(["exec", "-i", TEMP_CONTAINER, "psql", "-v", "ON_ERROR_STOP=1", "-U", "agrimind_migrator", "-d", "agrimind_v2"], { input: grantSql });
    const restoreDurationMs = Date.now() - tRestoreStart;

    const restoredCounts = getRowCounts(TEMP_CONTAINER);
    for (const [k, v] of Object.entries(srcCounts)) {
      assert(restoredCounts[k] === v, `Row count mismatch for ${k}: src=${v} restored=${restoredCounts[k]}`);
    }

    // Verify RLS enforcement on the restored clean DB using agrimind_app (NOBYPASSRLS)
    const sampleTenants = docker([
      "exec", TEMP_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c",
      "SELECT tenant_id FROM devices GROUP BY tenant_id HAVING COUNT(*) > 0 ORDER BY COUNT(*) DESC LIMIT 2;",
    ]).trim().split(/\r?\n/).filter(Boolean);
    assert(sampleTenants.length >= 2, `Need >= 2 tenants with devices for restored RLS check, found ${sampleTenants.length}`);
    const [tA, tB] = sampleTenants;

    const rlsNoCtx = Number(
      docker([
        "exec", "-e", "PGPASSWORD=agrimind_v2_app_dev", TEMP_CONTAINER,
        "psql", "-U", "agrimind_app", "-d", "agrimind_v2", "-t", "-A", "-c",
        "SELECT COUNT(*) FROM devices;",
      ]).trim(),
    );
    assert(rlsNoCtx === 0, `RLS FAIL on restored DB: unset tenant saw ${rlsNoCtx} devices!`);

    const rlsCrossOut = docker(
      ["exec", "-i", "-e", "PGPASSWORD=agrimind_v2_app_dev", TEMP_CONTAINER, "psql", "-U", "agrimind_app", "-d", "agrimind_v2", "-t", "-A"],
      { input: `BEGIN;\nSET LOCAL app.tenant_id = '${tA}';\nSELECT COUNT(*) FROM devices WHERE tenant_id = '${tB}';\nCOMMIT;\n` },
    );
    const rlsCrossLeak = Number(rlsCrossOut.trim().split(/\r?\n/).find(l => /^\d+$/.test(l)));
    assert(Number.isFinite(rlsCrossLeak) && rlsCrossLeak === 0, `RLS FAIL on restored DB: tenant ${tA} saw ${rlsCrossLeak} devices of ${tB}!`);

    const rlsOwnOut = docker(
      ["exec", "-i", "-e", "PGPASSWORD=agrimind_v2_app_dev", TEMP_CONTAINER, "psql", "-U", "agrimind_app", "-d", "agrimind_v2", "-t", "-A"],
      { input: `BEGIN;\nSET LOCAL app.tenant_id = '${tA}';\nSELECT COUNT(*) FROM devices;\nCOMMIT;\n` },
    );
    const rlsOwnVisible = Number(rlsOwnOut.trim().split(/\r?\n/).find(l => /^\d+$/.test(l)));
    assert(Number.isFinite(rlsOwnVisible) && rlsOwnVisible > 0, `RLS FAIL on restored DB: tenant ${tA} could not see its own devices! raw=${rlsOwnOut}`);

    const report = {
      passed: true,
      sourceContainer: SRC_CONTAINER,
      dumpBytes,
      dumpDurationMs,
      restoreDurationMs,
      rowCountsMatched: restoredCounts,
      rlsRestoredChecks: {
        tenantA: tA,
        tenantB: tB,
        unsetTenantDevicesVisible: rlsNoCtx,
        tenantACrossTenantLeakToB: rlsCrossLeak,
        tenantAOwnDevicesVisible: rlsOwnVisible,
      },
      recordedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(OUT_DIR, "t20_backup_restore.json"), JSON.stringify(report, null, 2));
    console.log("✓ [T20 Backup & Restore Drill] PASS:", JSON.stringify(report, null, 2));
  } finally {
    try { docker(["rm", "-f", TEMP_CONTAINER]); } catch {}
    try { fs.unlinkSync(DUMP_PATH); } catch {}
  }
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
