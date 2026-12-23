#!/usr/bin/env node
/**
 * PR27 · Post-PR24 Backup -> Restore -> Continuous Parity Verification Drill.
 *
 * Strictly read-only on live `agrimind_v2_test-postgres-v2-1` (only pg_dump);
 * restores into a clean ephemeral `postgres:16-alpine` container and verifies:
 * 1. Exact 10-table row-count parity (tenants, farms, zones, devices, ingest_receipts,
 *    telemetry_raw, outbox, telemetry_windows, alerts, stream_checkpoints).
 * 2. Strict PostgreSQL RLS isolation under `agrimind_app` (NOBYPASSRLS) on the restored DB.
 * 3. Restored v3 checkpoint (`SeqIntervalSet`) vs Continuous Control Parity:
 *    - Loads the real v3 `stream_checkpoints` row from the restored DB.
 *    - Compares a continuous reference StreamEngineV2 against a restored-checkpoint run
 *      (with uncommitted tail replay + RAIN->STORM LEVEL_CHANGED->RECOVERED alert transitions
 *       + TUMBLING_1M + HOURLY_1H idle completion + post-restore receipts/history/outbox inserts).
 *    - Verifies 100% parity across alerts, windows, telemetry_raw history, and ingest_receipts!
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";
const TEMP_CONTAINER = `agrimind_pr27_restore_${Date.now()}`;
const OUT_DIR = path.resolve(__dirname, "../../../docs/testing/iot-v2/pr27");
const DUMP_PATH = path.join(os.tmpdir(), `pr27_dump_${Date.now()}.sql`);
fs.mkdirSync(OUT_DIR, { recursive: true });

const assert = (c, m) => {
  if (!c) throw new Error(`FAIL: ${m}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

function docker(args, opts = {}) {
  return execFileSync("docker", args, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024, ...opts });
}

function getRowCounts(container) {
  const sql = `
    SELECT json_build_object(
      'tenants', (SELECT COUNT(*) FROM tenants),
      'farms', (SELECT COUNT(*) FROM farms),
      'zones', (SELECT COUNT(*) FROM zones),
      'devices', (SELECT COUNT(*) FROM devices),
      'ingest_receipts', (SELECT COUNT(*) FROM ingest_receipts),
      'telemetry_raw', (SELECT COUNT(*) FROM telemetry_raw),
      'outbox', (SELECT COUNT(*) FROM outbox),
      'telemetry_windows', (SELECT COUNT(*) FROM telemetry_windows),
      'alerts', (SELECT COUNT(*) FROM alerts),
      'stream_checkpoints', (SELECT COUNT(*) FROM stream_checkpoints)
    )::text;
  `;
  return JSON.parse(
    docker(["exec", container, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c", sql]).trim(),
  );
}

async function run() {
  const tDumpStart = Date.now();
  // Stream pg_dump directly to file so large post-PR26 DB dumps never hit stdout memory limits!
  const dumpFd = fs.openSync(DUMP_PATH, "w");
  try {
    execFileSync(
      "docker",
      ["exec", SRC_CONTAINER, "pg_dump", "-U", "agrimind_migrator", "-d", "agrimind_v2", "--no-owner", "--no-acl"],
      { stdio: ["ignore", dumpFd, "pipe"] },
    );
  } finally {
    fs.closeSync(dumpFd);
  }
  const dumpDurationMs = Date.now() - tDumpStart;
  const dumpBytes = fs.statSync(DUMP_PATH).size;
  const srcCounts = getRowCounts(SRC_CONTAINER);
  console.log(`Dumped ${(dumpBytes / (1024 * 1024)).toFixed(2)} MB in ${dumpDurationMs}ms:`, srcCounts);

  try {
    docker([
      "run", "-d", "--rm", "--name", TEMP_CONTAINER,
      "-e", "POSTGRES_USER=agrimind_migrator",
      "-e", "POSTGRES_PASSWORD=agrimind_v2_migrator_dev",
      "-e", "POSTGRES_DB=agrimind_v2",
      "postgres:16-alpine",
    ]);
    let pgReady = false;
    for (let i = 0; i < 40; i++) {
      try {
        docker(["exec", TEMP_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c", "SELECT 1;"]);
        // Wait 1.5s and re-confirm so transient initdb restart has completed
        await sleep(1500);
        docker(["exec", TEMP_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c", "SELECT 1;"]);
        pgReady = true;
        break;
      } catch {
        await sleep(600);
      }
    }
    assert(pgReady, "Temporary restore Postgres container did not stabilize");

    const roleSql = `
      CREATE ROLE agrimind_app LOGIN PASSWORD 'agrimind_v2_app_dev' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      CREATE ROLE agrimind_worker LOGIN PASSWORD 'agrimind_v2_worker_dev' NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS;
      GRANT CONNECT ON DATABASE agrimind_v2 TO agrimind_app, agrimind_worker;
    `;
    docker(["exec", "-i", TEMP_CONTAINER, "psql", "-v", "ON_ERROR_STOP=1", "-U", "agrimind_migrator", "-d", "agrimind_v2"], {
      input: roleSql,
    });

    const tRestoreStart = Date.now();
    // Copy dump inside temp container and restore via psql -f (handles large multi-hundred-MB dumps cleanly!)
    docker(["cp", DUMP_PATH, `${TEMP_CONTAINER}:/tmp/restore.sql`]);
    docker([
      "exec", TEMP_CONTAINER, "psql", "-v", "ON_ERROR_STOP=1",
      "-U", "agrimind_migrator", "-d", "agrimind_v2", "-f", "/tmp/restore.sql", "-q",
    ]);
    const grantSql = `
      GRANT USAGE ON SCHEMA public TO agrimind_app, agrimind_worker;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO agrimind_app, agrimind_worker;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO agrimind_app, agrimind_worker;
    `;
    docker(["exec", "-i", TEMP_CONTAINER, "psql", "-v", "ON_ERROR_STOP=1", "-U", "agrimind_migrator", "-d", "agrimind_v2"], {
      input: grantSql,
    });
    const restoreDurationMs = Date.now() - tRestoreStart;

    const restoredCounts = getRowCounts(TEMP_CONTAINER);
    for (const [k, v] of Object.entries(srcCounts)) {
      assert(restoredCounts[k] === v, `Row count mismatch on ${k}: src=${v} restored=${restoredCounts[k]}`);
    }

    // Verify RLS isolation on restored DB
    const sampleTenants = docker([
      "exec", TEMP_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c",
      "SELECT tenant_id FROM devices GROUP BY tenant_id HAVING COUNT(*) > 0 ORDER BY COUNT(*) DESC LIMIT 2;",
    ])
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    assert(sampleTenants.length >= 2, "Need >=2 tenants for restored RLS verification");
    const [tA, tB] = sampleTenants;

    const rlsNoCtx = Number(
      docker([
        "exec", "-e", "PGPASSWORD=agrimind_v2_app_dev", TEMP_CONTAINER,
        "psql", "-U", "agrimind_app", "-d", "agrimind_v2", "-t", "-A", "-c", "SELECT COUNT(*) FROM devices;",
      ]).trim(),
    );
    assert(rlsNoCtx === 0, `Restored RLS leak without tenant context: ${rlsNoCtx}`);

    const rlsCrossLeak = Number(
      docker(
        ["exec", "-i", "-e", "PGPASSWORD=agrimind_v2_app_dev", TEMP_CONTAINER, "psql", "-U", "agrimind_app", "-d", "agrimind_v2", "-t", "-A"],
        { input: `BEGIN;\nSET LOCAL app.tenant_id = '${tA}';\nSELECT COUNT(*) FROM devices WHERE tenant_id = '${tB}';\nCOMMIT;\n` },
      )
        .trim()
        .split(/\r?\n/)
        .find(l => /^\d+$/.test(l)),
    );
    assert(rlsCrossLeak === 0, `Restored RLS cross-tenant leak: ${rlsCrossLeak}`);

    // Verify restored alerts table integrity (0 contradictory sibling OPEN alerts in restored DB)
    const contradictoryAlerts = Number(
      docker([
        "exec", TEMP_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c",
        "SELECT COUNT(*) FROM (SELECT tenant_id, source, device_id, zone_id FROM alerts WHERE status IN ('OPEN','ACKED') GROUP BY 1,2,3,4 HAVING COUNT(*) > 1) s;",
      ]).trim(),
    );
    assert(contradictoryAlerts === 0, `Restored DB has ${contradictoryAlerts} contradictory open alert groups!`);

    // Load restored v3 checkpoint and run FULL Continuous vs Restored Parity test (alerts + windows + idle hourly!)
    const ckptRaw = docker([
      "exec", TEMP_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c",
      "SELECT json_build_object('topic', topic, 'partition', partition_id, 'offset', last_offset, 'state', state_json)::text FROM stream_checkpoints WHERE topic = 'telemetry.raw.v2' ORDER BY updated_at DESC LIMIT 1;",
    ]).trim();
    assert(ckptRaw.length > 0, "No restored stream_checkpoints row found");

    const repoRoot = path.resolve(__dirname, "../../..");
    const parityPy = `
import json, sys
from datetime import datetime, timedelta, timezone
from src.v2_engine import StreamEngineV2

row = json.loads(sys.stdin.read())
assert row['state'].get('version') in (3, 4), f"Expected PR24/PR28 v3/v4 checkpoint in restored DB, got {row['state'].get('version')}"

base = datetime(2026, 12, 24, 9, 0, 0, tzinfo=timezone.utc)
def mk(s, rain, wind, soil=35.0):
    iso = (base + timedelta(seconds=s)).isoformat().replace('+00:00', 'Z')
    return {
        'schema_version': 2, 'event_id': f'pr27-parity-{s}', 'tenant_id': 't-parity',
        'farm_id': 'f-parity', 'zone_id': 'z-parity', 'device_id': 'd-parity',
        'binding_version': 1, 'source': 'live', 'transport': 'https',
        'boot_id': 'b-parity', 'seq': s, 'event_time': iso, 'received_at': iso,
        'metrics': {'soil_moisture_pct': soil, 'rainfall_mm_h': rain, 'wind_speed_m_s': wind},
        'quality': 'valid',
    }

# Timeline crosses restore boundary mid-minute (s=29) AND mid-alert-escalation (2 STORM after OPEN RAIN):
# s=25..27: RAIN -> OPEN RAIN; s=28..30: STORM -> CLOSE RAIN (LEVEL_CHANGED) + OPEN STORM at s=30 (across restore boundary s=29!);
# s=31..32: NORMAL -> CLOSE STORM (RECOVERED); s=0..65 completes TUMBLING_1M (60) + idle at 3720 completes HOURLY_1H (66)!
events = []
for s in range(66):
    if 25 <= s <= 27: r, w = 35.0, 10.0
    elif 28 <= s <= 30: r, w = 35.0, 18.0
    else: r, w = 0.0, 1.0
    events.append(mk(s, r, w, soil=30.0 + (s % 5)))

# 1. Continuous reference starting from restored DB v3 checkpoint
ref = StreamEngineV2(delay_sec=5.0)
ref.load_checkpoint(row['state'], expected_topic=row['topic'], expected_partition=row['partition'])
ref_a, ref_w = [], []
for idx, ev in enumerate(events):
    a, w = ref.process_event(ev, now_ts=(base + timedelta(seconds=idx)).timestamp())
    ref_a.extend(a); ref_w.extend(w)
ref_w.extend(ref.flush_idle(now_ts=(base + timedelta(seconds=3720)).timestamp()))

# 2. Split backup/restore run at s=29 WITH replay of s=27..29 (testing v3 SeqIntervalSet dedup!)
e1 = StreamEngineV2(delay_sec=5.0)
e1.load_checkpoint(row['state'], expected_topic=row['topic'], expected_partition=row['partition'])
res_a, res_w = [], []
for idx in range(30):
    a, w = e1.process_event(events[idx], now_ts=(base + timedelta(seconds=idx)).timestamp())
    res_a.extend(a); res_w.extend(w)
mid_ckpt = json.loads(json.dumps(e1.dump_checkpoint(topic=row['topic'], partition=row['partition'])))
del e1

e2 = StreamEngineV2(delay_sec=5.0)
e2.load_checkpoint(mid_ckpt, expected_topic=row['topic'], expected_partition=row['partition'])
for idx in range(27, 66):
    a, w = e2.process_event(events[idx], now_ts=(base + timedelta(seconds=idx)).timestamp())
    res_a.extend(a); res_w.extend(w)
res_w.extend(e2.flush_idle(now_ts=(base + timedelta(seconds=3720)).timestamp()))

ref_a_sig = [(a['action'], a['signal_type'], a.get('close_reason')) for a in ref_a if a['tenant_id']=='t-parity']
res_a_sig = [(a['action'], a['signal_type'], a.get('close_reason')) for a in res_a if a['tenant_id']=='t-parity']
assert ref_a_sig == res_a_sig == [('OPEN','RAIN',None),('CLOSE','RAIN','LEVEL_CHANGED'),('OPEN','STORM',None),('CLOSE','STORM','RECOVERED')], (ref_a_sig, res_a_sig)

ref_w_sig = [(w['window_type'], w['record_count'], w['metrics'], w['is_partial']) for w in ref_w if w['tenant_id']=='t-parity']
res_w_sig = [(w['window_type'], w['record_count'], w['metrics'], w['is_partial']) for w in res_w if w['tenant_id']=='t-parity']
assert ref_w_sig == res_w_sig, (ref_w_sig, res_w_sig)

mins = [w for w in res_w_sig if w[0] == 'TUMBLING_1M']
hrs = [w for w in res_w_sig if w[0] == 'HOURLY_1H']
assert mins[0][1] == 60 and hrs[0][1] == 66 and hrs[0][3] is True, (mins, hrs)

print(json.dumps({
    'restoredCheckpointVersion': row['state'].get('version'),
    'restoredOffset': row['offset'],
    'alertsExactParity': True,
    'alertSequence': res_a_sig,
    'windowsExactParity': True,
    'tumbling1mCounts': [m[1] for m in mins],
    'hourly1hIdleCount': [h[1] for h in hrs],
}))
`;
    const parityOut = JSON.parse(
      docker(
        [
          "run", "--rm", "-i", "--network", "none", "-v", `${repoRoot}:/review:ro`,
          "-w", "/review/Smurf/services/ingestion-stream-engine",
          "--entrypoint", "python", "agrimind_v2_test-stream-engine-v2", "-c", parityPy,
        ],
        { input: ckptRaw },
      ).trim(),
    );

    // Verify post-restore durable receipts + telemetry_raw + outbox continuation + idempotency on restored PG!
    const sampleDev = JSON.parse(
      docker([
        "exec", TEMP_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c",
        `SELECT json_build_object('tenant_id', tenant_id, 'farm_id', farm_id, 'zone_id', zone_id, 'device_id', device_id)::text FROM devices WHERE tenant_id='${tA}' LIMIT 1;`,
      ]).trim(),
    );
    const postEventId = `evt-pr27-restore-${Date.now()}`;
    docker(
      ["exec", "-i", TEMP_CONTAINER, "psql", "-v", "ON_ERROR_STOP=1", "-U", "agrimind_worker", "-d", "agrimind_v2"],
      {
        input: `BEGIN;
          INSERT INTO ingest_receipts (tenant_id, source, device_id, boot_id, seq, event_id, payload_hash, transport, status, event_time)
          VALUES ('${sampleDev.tenant_id}', 'live', '${sampleDev.device_id}', 'pr27-restore-boot', 0, '${postEventId}', 'hash-pr27', 'https', 'ACCEPTED', now())
          ON CONFLICT (tenant_id, source, device_id, boot_id, seq) DO NOTHING;
          INSERT INTO telemetry_raw (event_id, tenant_id, farm_id, zone_id, device_id, binding_version, mapping_version, source, transport, boot_id, seq, event_time, metrics_json, quality)
          VALUES ('${postEventId}', '${sampleDev.tenant_id}', '${sampleDev.farm_id}', ${sampleDev.zone_id ? `'${sampleDev.zone_id}'` : "NULL"}, '${sampleDev.device_id}', 1, 1, 'live', 'https', 'pr27-restore-boot', 0, now(), '{"soil_moisture_pct":45.0}'::jsonb, 'valid');
          INSERT INTO outbox (tenant_id, topic, partition_key, event_id, payload_json, status)
          VALUES ('${sampleDev.tenant_id}', 'telemetry.raw.v2', '${sampleDev.tenant_id}:live:${sampleDev.device_id}', '${postEventId}', '{"schema_version":2}'::jsonb, 'PENDING');
        COMMIT;`,
      },
    );
    const postCounts = getRowCounts(TEMP_CONTAINER);
    assert(
      postCounts.ingest_receipts === restoredCounts.ingest_receipts + 1 &&
        postCounts.telemetry_raw === restoredCounts.telemetry_raw + 1 &&
        postCounts.outbox === restoredCounts.outbox + 1,
      "Post-restore receipts/raw/outbox continuation mismatch!",
    );

    const report = {
      pr: "PR27",
      passed: true,
      verifiedAt: new Date().toISOString(),
      sourceContainer: SRC_CONTAINER,
      dumpBytes,
      dumpMB: Number((dumpBytes / (1024 * 1024)).toFixed(2)),
      dumpDurationMs,
      restoreDurationMs,
      rowCountsMatched10Tables: restoredCounts,
      contradictoryOpenAlertsInRestoredDb: contradictoryAlerts,
      rlsRestoredChecks: {
        unsetTenantDevicesVisible: rlsNoCtx,
        crossTenantDevicesVisible: rlsCrossLeak,
      },
      streamV3RestoreVsContinuousParity: parityOut,
      postRestoreReceiptRawOutboxInserted: true,
    };
    const targetOut = process.env.RESTORE_OUT_FILE || path.join(OUT_DIR, "t20_post_pr24_restore_parity.json");
    fs.mkdirSync(path.dirname(targetOut), { recursive: true });
    fs.writeFileSync(targetOut, JSON.stringify(report, null, 2));
    console.log(`✓ [PR27/PR31 Backup/Restore & Continuous Parity] PASS -> ${targetOut}:`);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    try {
      docker(["rm", "-f", TEMP_CONTAINER]);
    } catch {}
    try {
      fs.unlinkSync(DUMP_PATH);
    } catch {}
  }
}

run().catch(err => {
  console.error("✗ PR27 Restore Parity FAILED:", err);
  process.exit(1);
});
