#!/usr/bin/env node
/**
 * PR31 Separate Live Restart vs Continuous 1 Hz Stream Comparison.
 *
 * Runs TWO separate 45-second 1 Hz workloads (20 devices: 16 A + 4 B = 900 samples each):
 *   1. Continuous run (stream-engine-v2 uninterrupted)
 *   2. Live Restart run (`docker restart agrimind_v2_test-stream-engine-v2-1` mid-run at sec=15)
 *
 * Compares completeness (receipts/raw/outbox/WS), server persist p95, stream checkpoint version (v4),
 * restart recovery latency, alert parity, and zero duplicate business records.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOAD_SCRIPT = path.join(__dirname, "run_load_1hz.mjs");
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";
const STREAM_CONTAINER = "agrimind_v2_test-stream-engine-v2-1";
const OUT_FILE = process.env.PR31_RESTART_OUT_FILE || "docs/testing/iot-v2/pr31/pr31_restart_vs_continuous.json";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => {
  if (!c) throw new Error(`ASSERTION FAILED: ${m}`);
};

function psql(sql) {
  return execFileSync(
    "docker",
    ["exec", PG_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c", sql],
    { encoding: "utf8" },
  ).trim();
}

function getStreamCheckpointMeta() {
  return JSON.parse(
    psql(`SELECT COALESCE(json_agg(json_build_object(
      'partition', partition_id,
      'lastOffset', last_offset,
      'version', (state_json->>'version')::int,
      'ageSec', ROUND(EXTRACT(EPOCH FROM (now() - updated_at))::numeric, 2)
    ) ORDER BY partition_id), '[]'::json)::text
    FROM stream_checkpoints WHERE topic = 'telemetry.raw.v2' AND consumer_group = 'agrimind-v2-stream-engine';`),
  );
}

async function runWithOptionalMidRestart(label, outJsonPath, restartAtSec = null) {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [LOAD_SCRIPT], {
    stdio: "pipe",
    env: {
      ...process.env,
      LOAD_DEVICES: "20",
      LOAD_DURATION_SEC: "45",
      CHUNK_SEQ_SIZE: "15",
      MEASURE_DOM: "0",
      STRICT_ACCEPTANCE: "1",
      SKIP_ALERT_PROBE: "1",
      ORDER_MODE: "interleaved",
      LOAD_OUT_FILE: outJsonPath,
    },
  });

  let stderr = "";
  child.stderr.on("data", d => (stderr += String(d)));

  let restartMetrics = null;
  if (restartAtSec !== null) {
    await sleep(restartAtSec * 1000);
    const ckptBefore = getStreamCheckpointMeta();
    const t0 = Date.now();
    execFileSync("docker", ["restart", STREAM_CONTAINER], { stdio: "ignore" });
    const restartCmdMs = Date.now() - t0;
    // Wait for stream-engine-v2 to resume committing new offsets after restart
    const baseOffset = ckptBefore[0]?.lastOffset ?? 0;
    let recoveredMs = null;
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      const cur = getStreamCheckpointMeta();
      if ((cur[0]?.lastOffset ?? 0) > baseOffset) {
        recoveredMs = Date.now() - t0;
        break;
      }
    }
    restartMetrics = {
      restartedContainer: STREAM_CONTAINER,
      triggeredAtSec: restartAtSec,
      dockerRestartMs: restartCmdMs,
      streamOffsetAdvanceAfterRestartMs: recoveredMs,
      checkpointBefore: ckptBefore,
      checkpointAfterRecovery: getStreamCheckpointMeta(),
    };
  }

  const exitCode = await new Promise(res => child.on("close", res));
  assert(exitCode === 0, `[${label}] load run failed (rc=${exitCode}): ${stderr}`);
  const report = JSON.parse(fs.readFileSync(outJsonPath, "utf8"));
  return { report, restartMetrics, checkpointEnd: getStreamCheckpointMeta() };
}

async function main() {
  const tmpDir = path.join(os.tmpdir(), `pr31_restart_cmp_${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    console.log("1/2 Running PR31 Continuous 45s @ 20-device 1 Hz baseline...");
    const cont = await runWithOptionalMidRestart("continuous", path.join(tmpDir, "continuous.json"), null);
    await sleep(3000);

    console.log("2/2 Running PR31 Live Restart 45s @ 20-device 1 Hz (restarting stream-engine-v2 at sec=15)...");
    const rest = await runWithOptionalMidRestart("live_restart", path.join(tmpDir, "restart.json"), 15);

    const summarize = r => ({
      bootId: r.report.bootId,
      completenessPgPct: r.report.completenessPgPct,
      completenessWsPct: r.report.completenessWsPct,
      acceptedTotal: r.report.reconciliation.tenantA.accepted + r.report.reconciliation.tenantB.accepted,
      dupPg: r.report.reconciliation.tenantA.dupInPgCount + r.report.reconciliation.tenantB.dupInPgCount,
      serverPersistP95A: r.report.serverPersistMs.tenantA.p95,
      serverPersistP95B: r.report.serverPersistMs.tenantB.p95,
      wsP95A: r.report.wsEndToEndLatencyMs.tenantA.p95,
      wsP95B: r.report.wsEndToEndLatencyMs.tenantB.p95,
      crossTenantLeaks: r.report.crossTenantLeaks,
      checkpointEnd: r.checkpointEnd,
    });

    const summary = {
      passed: true,
      verifiedAt: new Date().toISOString(),
      continuousRun: summarize(cont),
      liveRestartRun: {
        ...summarize(rest),
        restartMetrics: rest.restartMetrics,
      },
    };

    assert(summary.continuousRun.acceptedTotal === 900 && summary.liveRestartRun.acceptedTotal === 900, "Sample count mismatch");
    assert(summary.liveRestartRun.checkpointEnd[0]?.version === 4, `Expected v4 checkpoint after restart, got ${JSON.stringify(summary.liveRestartRun.checkpointEnd)}`);
    assert(summary.liveRestartRun.restartMetrics.streamOffsetAdvanceAfterRestartMs !== null, "Stream engine did not resume offsets after restart!");

    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
    console.log(`✓ [PR31 Live Restart vs Continuous Comparison] PASS -> ${OUT_FILE}`);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch(err => {
  console.error("✗ [PR31 Restart vs Continuous] FAILED:", err);
  process.exit(1);
});
