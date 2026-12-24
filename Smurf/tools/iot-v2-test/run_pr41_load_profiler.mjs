#!/usr/bin/env node
/**
 * PR41 (GS09) Controlled Zero-Browser Load Profiler & Bottleneck Isolation Tool.
 *
 * Measures per-stage latency (p50/p95/p99) while changing ONE variable at a time:
 *   - LOAD_DEVICES: 10 -> 25 -> 50 -> 100 (at 1 Hz, 80% Tenant A / 20% Tenant B)
 *   - MID_RUN_RECONCILE: 0 (post-load read-only audit only) vs 1 (mid-run PG outbox/raw/receipts reconcile)
 *   - DISPATCH_MODE: "burst" (all devices fired at t=0ms of each second, matching PR31/PR36)
 *                    vs "staggered" (evenly spaced across each 1000ms tick, identical 1 Hz/device)
 *
 * Pure measurement tool: makes ZERO PostgreSQL or Windows OS config changes, keeps auto-purge OFF,
 * enforces disk & virtual-memory safety guards, and runs read-only post-load bootId audit.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { LatencyHistogram } from "./load_reconciler_lib.mjs";
import { auditBootId } from "./audit_boot_reconciliation.mjs";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const WebSocket = require("../../services/web-backend/node_modules/ws");

const API_ROOT = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WS_URL = process.env.V2_WS_URL || "ws://127.0.0.1:18000/ws";
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";

const DEVICE_COUNT = Math.max(2, Number(process.env.LOAD_DEVICES || 10));
const DURATION_SEC = Math.max(10, Number(process.env.SOAK_DURATION_SEC || 60));
const DISPATCH_MODE = (process.env.DISPATCH_MODE || "burst").toLowerCase(); // "burst" | "staggered"
const MID_RUN_RECONCILE = process.env.MID_RUN_RECONCILE === "1";
const MID_RUN_RECONCILE_EVERY_SEC = Math.max(15, Number(process.env.MID_RUN_RECONCILE_EVERY_SEC || 30));
const MIN_FREE_DISK_GB = Number(process.env.MIN_FREE_DISK_GB || 8);
const MAX_VM_PCT = Number(process.env.MAX_VM_PCT || 96);
const STRICT_ACCEPTANCE = process.env.STRICT_ACCEPTANCE !== "0" && !process.argv.includes("--no-strict");
const SIMULATE_GATE_FAIL = process.env.PR44_SIMULATE_GATE_FAIL === "1";
const OUT_FILE = path.resolve(
  process.env.PR41_OUT_FILE || `docs/testing/iot-v2/pr41/profile_${DEVICE_COUNT}dev_${DURATION_SEC}s_${DISPATCH_MODE}.json`,
);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => {
  if (!c) throw new Error(`PR41 ASSERTION FAILED: ${m}`);
};

async function api(urlPath, { method = "GET", cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${API_ROOT}${urlPath}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, json };
}

async function psqlText(sql) {
  const { stdout } = await execFileAsync(
    "docker",
    ["exec", PG_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c", sql],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  return stdout.trim();
}

async function getResourceAndStorageAudit() {
  let host = {};
  try {
    const { stdout } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "$os=Get-CimInstance Win32_OperatingSystem; $cpu=(Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average; @{ freeDiskCGb=[math]::Round((Get-PSDrive C).Free/1GB,2); freeDiskDGb=[math]::Round((Get-PSDrive D).Free/1GB,2); vmUsedMb=[math]::Round(($os.TotalVirtualMemorySize-$os.FreeVirtualMemory)/1024,1); vmLimitMb=[math]::Round($os.TotalVirtualMemorySize/1024,1); cpuPct=[math]::Round([double]$cpu,1) } | ConvertTo-Json -Compress",
      ],
      { encoding: "utf8" },
    );
    host = JSON.parse(stdout.trim());
    host.vmUsedPct = host.vmLimitMb ? Number(((host.vmUsedMb / host.vmLimitMb) * 100).toFixed(1)) : null;
  } catch {}

  let pgStorage = null;
  try {
    pgStorage = JSON.parse(
      await psqlText(`SELECT json_build_object(
        'dbBytes', pg_database_size('agrimind_v2'),
        'outboxBytes', pg_total_relation_size('outbox'),
        'telemetryRawBytes', pg_total_relation_size('telemetry_raw'),
        'ingestReceiptsBytes', pg_total_relation_size('ingest_receipts'),
        'streamCheckpointsBytes', pg_total_relation_size('stream_checkpoints'),
        'walBytes', (SELECT COALESCE(SUM(size), 0)::bigint FROM pg_ls_waldir()),
        'outboxPending', (SELECT COUNT(*)::int FROM outbox WHERE status = 'PENDING')
      )::text;`),
    );
  } catch {}

  let redpandaDataBytes = null;
  try {
    const { stdout } = await execFileAsync(
      "docker",
      ["exec", "agrimind_v2_test-redpanda-v2-1", "sh", "-c", "du -sb /var/lib/redpanda/data | cut -f1"],
      { encoding: "utf8" },
    );
    const n = Number(stdout.trim());
    if (Number.isFinite(n)) redpandaDataBytes = n;
  } catch {}

  let dockerDf = [];
  try {
    const { stdout } = await execFileAsync("docker", ["system", "df", "--format", "{{json .}}"], { encoding: "utf8" });
    dockerDf = stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map(l => JSON.parse(l));
  } catch {}

  let containerStats = [];
  try {
    const { stdout } = await execFileAsync(
      "docker",
      ["stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}"],
      { encoding: "utf8" },
    );
    containerStats = stdout
      .split(/\r?\n/)
      .filter(l => l.startsWith("agrimind_v2_test"))
      .map(l => {
        const [name, cpu, mem] = l.split("\t");
        return { name, cpu, mem };
      });
  } catch {}

  return {
    at: new Date().toISOString(),
    host: {
      ...host,
      totalRamGb: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
      freeRamGb: Number((os.freemem() / 1024 ** 3).toFixed(2)),
      loadGenNodeRssMb: Number((process.memoryUsage().rss / 1024 ** 2).toFixed(2)),
    },
    pgStorage,
    redpandaDataBytes,
    dockerDf,
    containerStats,
  };
}

async function setupUser(name, email, password, count) {
  let r = await api("/api/v1/auth/register", { method: "POST", body: { name, email, password } });
  if (r.status === 409) r = await api("/api/v1/auth/login", { method: "POST", body: { email, password } });
  assert(r.status === 200 || r.status === 201, `Auth failed for ${email}: ${r.status}`);
  const cookie = r.headers.get("set-cookie")?.split(";")[0];
  const farms = (await api("/api/v2/farms", { cookie })).json;
  const tenantId = r.json?.tenantId || r.json?.user?.tenantId || farms?.tenantId;
  const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: `PR41Farm-${name}` } })).json;
  const zone = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: "Zone-PR41" } })).json;
  const devices = [];
  for (let i = 0; i < count; i++) {
    const d = (
      await api("/api/v2/iot/devices", {
        method: "POST",
        cookie,
        body: {
          farmId: farm.farmId,
          zoneId: zone.zoneId,
          displayCode: `PR41-${name}-${String(i + 1).padStart(3, "0")}`,
          name: `Sensor ${i + 1}`,
          deviceType: "SOIL",
          sampleIntervalSec: 1,
          protocol: "https",
          fieldMapping: { moisture: "soil_moisture_pct" },
        },
      })
    ).json;
    devices.push({ deviceId: d.device.deviceId, key: d.credential.secret, tenantId, owner: name, idx: i });
  }
  return { name, cookie, tenantId, devices };
}

function connectWs(cookie, expectedTenant, bootId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, { headers: { Cookie: cookie } });
    const seenIds = new Set();
    let duplicates = 0;
    let crossTenantLeaks = 0;
    const endToEndHist = new LatencyHistogram();
    ws.on("open", () => {
      ws.send(JSON.stringify({ action: "subscribe", sources: ["live"] }));
      resolve({ ws, seenIds, getStats: () => ({ seen: seenIds.size, duplicates, crossTenantLeaks, latencyMs: endToEndHist.summary() }) });
    });
    ws.on("message", raw => {
      const nowMs = Date.now();
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type !== "TELEMETRY_V2" || !msg.data) return;
        const d = msg.data;
        if (d.tenant_id && d.tenant_id !== expectedTenant) {
          crossTenantLeaks++;
          return;
        }
        if (d.boot_id !== bootId) return;
        if (d.event_id) {
          if (seenIds.has(d.event_id)) duplicates++;
          else seenIds.add(d.event_id);
        }
        if (d.received_at) {
          const rxMs = Date.parse(d.received_at);
          if (Number.isFinite(rxMs)) endToEndHist.record(Math.max(0, nowMs - rxMs));
        }
      } catch {}
    });
    ws.on("error", reject);
  });
}

async function main() {
  const preflight = await getResourceAndStorageAudit();
  console.log(
    `[PR41 Profiler] Preflight: devices=${DEVICE_COUNT} dur=${DURATION_SEC}s mode=${DISPATCH_MODE} midReconcile=${MID_RUN_RECONCILE} C:free=${preflight.host.freeDiskCGb}GB vmPct=${preflight.host.vmUsedPct}%`,
  );
  if (preflight.host.freeDiskCGb != null && preflight.host.freeDiskCGb < MIN_FREE_DISK_GB) {
    throw new Error(`DISK SAFETY ABORT: C: free=${preflight.host.freeDiskCGb}GB < ${MIN_FREE_DISK_GB}GB`);
  }
  if (preflight.host.vmUsedPct != null && preflight.host.vmUsedPct > MAX_VM_PCT) {
    throw new Error(`MEMORY SAFETY ABORT: host VM=${preflight.host.vmUsedPct}% > ${MAX_VM_PCT}%`);
  }

  const tag = Date.now().toString(36);
  const bootId = `pr41-${DEVICE_COUNT}d-${DISPATCH_MODE}-${tag}`;
  const countA = Math.max(1, Math.round(DEVICE_COUNT * 0.8));
  const countB = Math.max(1, DEVICE_COUNT - countA);
  const userA = await setupUser("A", `pr41_a_${tag}@test.local`, "LoadPass@123", countA);
  const userB = await setupUser("B", `pr41_b_${tag}@test.local`, "LoadPass@123", countB);

  // Reset server metric windows right before load starts so histograms reflect ONLY this step!
  await api("/api/v2/metrics?reset=1", { cookie: userA.cookie });

  const wsA = await connectWs(userA.cookie, userA.tenantId, bootId);
  const wsB = await connectWs(userB.cookie, userB.tenantId, bootId);

  const loadGenEl = monitorEventLoopDelay({ resolution: 20 });
  loadGenEl.enable();

  const allDevices = [...userA.devices, ...userB.devices];
  const schedLag = new LatencyHistogram();
  const srvPersistA = new LatencyHistogram();
  const srvPersistB = new LatencyHistogram();
  const httpRtt = new LatencyHistogram();

  let attemptedA = 0, attemptedB = 0;
  let confirmedA = 0, confirmedB = 0;
  const failuresByCode = {};
  const midRunReconcileTimingsMs = [];
  let abortedEarly = false;
  let abortReason = null;

  const activeInflight = new Set();
  const startedAt = Date.now();
  let executedSec = 0;

  for (let sec = 0; sec < DURATION_SEC; sec++) {
    const targetMs = startedAt + sec * 1000;
    const now = Date.now();
    if (now < targetMs) await sleep(targetMs - now);
    schedLag.record(Math.max(0, Date.now() - targetMs));
    executedSec = sec + 1;

    // Optional mid-run reconcile query (same JSONB outbox + receipts + raw scan as PR31/PR36) to isolate its exact latency impact!
    if (MID_RUN_RECONCILE && sec > 0 && sec % MID_RUN_RECONCILE_EVERY_SEC === 0) {
      const rq0 = Date.now();
      const sql = `SELECT
        (SELECT COUNT(*) FROM ingest_receipts WHERE boot_id = '${bootId}'),
        (SELECT COUNT(*) FROM telemetry_raw WHERE boot_id = '${bootId}'),
        (SELECT COUNT(*) FROM outbox WHERE payload_json->>'boot_id' = '${bootId}');`;
      psqlText(sql)
        .then(() => midRunReconcileTimingsMs.push(Date.now() - rq0))
        .catch(() => midRunReconcileTimingsMs.push(-(Date.now() - rq0)));
    }

    const measuredAtBase = Date.now();
    const spacingMs = DISPATCH_MODE === "staggered" ? 1000 / allDevices.length : 0;

    for (let i = 0; i < allDevices.length; i++) {
      const dev = allDevices[i];
      if (dev.owner === "A") attemptedA++;
      else attemptedB++;

      const dispatchOne = async () => {
        if (spacingMs > 0) {
          const offsetMs = Math.floor(i * spacingMs);
          if (offsetMs > 0) await sleep(offsetMs);
        }
        const t0 = Date.now();
        try {
          const r = await api("/api/v2/iot/ingest", {
            method: "POST",
            headers: { "X-Device-Key": dev.key },
            body: {
              boot_id: bootId,
              seq: sec,
              measured_at: new Date(measuredAtBase + Math.floor(i * spacingMs)).toISOString(),
              metrics: { moisture: Number(((dev.owner === "A" ? 30 : 70) + ((sec % 60) / 100)).toFixed(2)) },
            },
          });
          const dt = Date.now() - t0;
          httpRtt.record(dt);
          if ((r.status === 202 || r.status === 200) && r.json?.event_id) {
            const srvMs = typeof r.json?.server_processing_ms === "number" ? r.json.server_processing_ms : dt;
            if (dev.owner === "A") {
              confirmedA++;
              srvPersistA.record(srvMs);
            } else {
              confirmedB++;
              srvPersistB.record(srvMs);
            }
          } else {
            const k = `HTTP_${r.status}`;
            failuresByCode[k] = (failuresByCode[k] || 0) + 1;
          }
        } catch (err) {
          const k = `NET_${err?.cause?.code || err?.code || err?.name || "ERR"}`;
          failuresByCode[k] = (failuresByCode[k] || 0) + 1;
        }
      };

      const p = dispatchOne();
      activeInflight.add(p);
      p.finally(() => activeInflight.delete(p));
    }

    if (abortedEarly) break;
    // Periodic safety guard every 30s (non-blocking so `docker stats` / PowerShell never stalls the 1 Hz scheduler!)
    if (sec > 0 && sec % 30 === 0) {
      void getResourceAndStorageAudit()
        .then(midSnap => {
          if (midSnap.host.freeDiskCGb != null && midSnap.host.freeDiskCGb < MIN_FREE_DISK_GB) {
            abortedEarly = true;
            abortReason = `DISK_LOW:${midSnap.host.freeDiskCGb}GB`;
          } else if (midSnap.host.vmUsedPct != null && midSnap.host.vmUsedPct > MAX_VM_PCT) {
            abortedEarly = true;
            abortReason = `VM_HIGH:${midSnap.host.vmUsedPct}%`;
          }
        })
        .catch(() => {});
    }
  }

  while (activeInflight.size > 0) await Promise.all(Array.from(activeInflight));
  const totalWallMs = Date.now() - startedAt;

  // Snapshot server stage metrics right after load ends (before post-load audit drains)
  const serverMetricsRightAfterLoad = (await api("/api/v2/metrics", { cookie: userA.cookie })).json;

  // Wait cleanly for outbox pending == 0 and WS delivery to settle before read-only audit!
  const settleDeadline = Date.now() + 20_000;
  const expectedTotal = confirmedA + confirmedB;
  while (Date.now() < settleDeadline) {
    const wsTotal = wsA.seenIds.size + wsB.seenIds.size;
    const pending = Number((await psqlText(`SELECT COUNT(*) FROM outbox WHERE payload_json->>'boot_id' = '${bootId}' AND status = 'PENDING';`)) || 0);
    if (pending === 0 && wsTotal >= expectedTotal) break;
    await sleep(300);
  }

  const nsToMs = ns => Number((Math.max(0, ns) / 1e6).toFixed(2));
  const loadGenEventLoopLagMs = {
    p50: nsToMs(loadGenEl.percentile(50)),
    p95: nsToMs(loadGenEl.percentile(95)),
    p99: nsToMs(loadGenEl.percentile(99)),
    max: nsToMs(loadGenEl.max),
  };
  loadGenEl.disable();

  const wsStatsA = wsA.getStats();
  const wsStatsB = wsB.getStats();
  wsA.ws.close();
  wsB.ws.close();

  // Read-only post-load reconciliation audit by boot_id!
  const readOnlyAudit = await auditBootId({ bootId });
  const postflight = await getResourceAndStorageAudit();

  const nominalExpected = DEVICE_COUNT * DURATION_SEC;
  const totalAttempted = attemptedA + attemptedB;
  const totalConfirmed = confirmedA + confirmedB;
  const uniquePersistedInPg = readOnlyAudit.pgAudit.tables.ingest_receipts.uniqueEventIds;
  const notSent = Math.max(0, nominalExpected - totalAttempted);
  const savedButClientTimedOut = Math.max(0, uniquePersistedInPg - totalConfirmed);
  const unpersistedAfterAttempt = Math.max(0, totalAttempted - uniquePersistedInPg);
  const sentNotSeenAtServer = unpersistedAfterAttempt === 0 ? 0 : null;

  const sLag = schedLag.summary();
  const sPerA = srvPersistA.summary();
  const sPerB = srvPersistB.summary();
  const rttSum = httpRtt.summary();

  // Evaluate against the EXACT unchanged matrix thresholds (04-nghiem-thu.md / PR35)!
  const gateFailures = [];
  if (abortedEarly) gateFailures.push(`ABORTED_EARLY:${abortReason}`);
  if (SIMULATE_GATE_FAIL) gateFailures.push("SIMULATED_PR44_GATE_FAILURE");
  if (totalConfirmed !== nominalExpected) gateFailures.push(`CONFIRMED_MISMATCH:${totalConfirmed}/${nominalExpected}`);
  if (uniquePersistedInPg !== nominalExpected) gateFailures.push(`PG_PERSISTED_MISMATCH:${uniquePersistedInPg}/${nominalExpected}`);
  if (!readOnlyAudit.acceptance?.passed) {
    gateFailures.push(...(readOnlyAudit.acceptance?.failureReasons || ["PG_AUDIT_FAILED"]));
  }
  if (wsStatsA.crossTenantLeaks + wsStatsB.crossTenantLeaks > 0) gateFailures.push("CROSS_TENANT_WS_LEAK");
  if (wsStatsA.seen + wsStatsB.seen !== nominalExpected) gateFailures.push(`WS_MISMATCH:${wsStatsA.seen + wsStatsB.seen}/${nominalExpected}`);
  if (sLag.p95 == null) gateFailures.push("MISSING_METRIC:SCHED_LAG_P95");
  else if (sLag.p95 > 250) gateFailures.push(`SCHED_LAG_P95:${sLag.p95}>250`);
  if (sPerA.p95 == null) gateFailures.push("MISSING_METRIC:SRV_PERSIST_A_P95");
  else if (sPerA.p95 > 500) gateFailures.push(`SRV_PERSIST_A_P95:${sPerA.p95}>500`);
  if (sPerB.p95 == null) gateFailures.push("MISSING_METRIC:SRV_PERSIST_B_P95");
  else if (sPerB.p95 > 500) gateFailures.push(`SRV_PERSIST_B_P95:${sPerB.p95}>500`);
  if (wsStatsA.latencyMs.p95 == null || wsStatsB.latencyMs.p95 == null) gateFailures.push("MISSING_METRIC:WS_P95");
  else if (wsStatsA.latencyMs.p95 > 2000 || wsStatsB.latencyMs.p95 > 2000) gateFailures.push(`WS_P95_EXCEEDED:${wsStatsA.latencyMs.p95}/${wsStatsB.latencyMs.p95}`);
  if (wsStatsA.latencyMs.p99 == null || wsStatsB.latencyMs.p99 == null) gateFailures.push("MISSING_METRIC:WS_P99");
  else if (wsStatsA.latencyMs.p99 > 5000 || wsStatsB.latencyMs.p99 > 5000) gateFailures.push(`WS_P99_EXCEEDED:${wsStatsA.latencyMs.p99}/${wsStatsB.latencyMs.p99}`);
  const accountingEquationCheck =
    totalConfirmed + savedButClientTimedOut + unpersistedAfterAttempt + notSent === nominalExpected;
  if (!accountingEquationCheck) gateFailures.push("ACCOUNTING_EQUATION_MISMATCH");

  const gatePassed = gateFailures.length === 0;
  const exitCode = STRICT_ACCEPTANCE && !gatePassed ? 1 : 0;

  const report = {
    pr: "PR44_PROFILER",
    bootId,
    config: {
      deviceCount: DEVICE_COUNT,
      devicesTenantA: countA,
      devicesTenantB: countB,
      durationSecRequested: DURATION_SEC,
      durationSecExecuted: executedSec,
      browsersOpened: 0,
      dispatchMode: DISPATCH_MODE,
      midRunReconcile: MID_RUN_RECONCILE,
      midRunReconcileEverySec: MID_RUN_RECONCILE ? MID_RUN_RECONCILE_EVERY_SEC : null,
      strictAcceptanceMode: STRICT_ACCEPTANCE,
      totalWallMs,
      abortedEarly,
      abortReason,
    },
    accounting: {
      nominalExpected,
      notSent,
      clientAttempted: totalAttempted,
      serverReceived: null,
      serverReceivedStatus: "NOT_MEASURED",
      clientConfirmed: totalConfirmed,
      httpFailuresByCode: failuresByCode,
      uniquePersistedInPg,
      savedButClientTimedOut,
      unpersistedAfterAttempt,
      sentNotSeenAtServer,
      dropLocationStatus: unpersistedAfterAttempt === 0 ? "NO_UNPERSISTED_SAMPLES" : "UNDETERMINED_NO_SERVER_INGRESS_LOG",
      wsDeliveredA: wsStatsA.seen,
      wsDeliveredB: wsStatsB.seen,
      wsDuplicates: wsStatsA.duplicates + wsStatsB.duplicates,
      crossTenantWsLeaks: wsStatsA.crossTenantLeaks + wsStatsB.crossTenantLeaks,
      accountingEquationCheck,
    },
    stageLatenciesMs: {
      clientScheduleLag: sLag,
      clientHttpRoundTrip: rttSum,
      serverPersistA: sPerA,
      serverPersistB: sPerB,
      wsEndToEndA: wsStatsA.latencyMs,
      wsEndToEndB: wsStatsB.latencyMs,
      loadGenEventLoopLag: loadGenEventLoopLagMs,
      serverEventLoopLag: serverMetricsRightAfterLoad?.eventLoopDelayMs || null,
      serverIngestTotal: serverMetricsRightAfterLoad?.ingest?.latencyMs || null,
      serverPgPoolWait: serverMetricsRightAfterLoad?.pgPool?.workerPool || null,
      serverPgTx: serverMetricsRightAfterLoad?.ingest?.txLatencyMs || null,
      serverOutboxPublishLag: serverMetricsRightAfterLoad?.outbox?.publishLagMs || null,
      serverOutboxDbMarkLag: serverMetricsRightAfterLoad?.outbox?.dbMarkLagMs || null,
      serverOutboxProcessAckLag: serverMetricsRightAfterLoad?.outbox?.processAckLagMs || null,
      serverOutboxLagComparisonWindow: serverMetricsRightAfterLoad?.outbox?.lagComparisonWindow || null,
      serverOutboxBatchFlush: serverMetricsRightAfterLoad?.outbox?.batchFlushMs || null,
      midRunReconcileQueryMs: midRunReconcileTimingsMs,
    },
    matrixGateEvaluation: {
      passed: gatePassed,
      exitCode,
      strictAcceptanceMode: STRICT_ACCEPTANCE,
      thresholds: { scheduleLagP95Ms: 250, serverPersistP95Ms: 500, wsP95Ms: 2000, wsP99Ms: 5000 },
      failures: gateFailures,
      browserSessionsStatus: "NOT_MEASURED_ZERO_BROWSER_STEP",
    },
    readOnlyPgAudit: readOnlyAudit.pgAudit,
    resources: {
      preflight,
      postflight,
      serverProcessMemoryMb: serverMetricsRightAfterLoad?.processMemoryMb || null,
    },
  };

  // PR44: ALWAYS save JSON report BEFORE exiting (even when gate fails in strict acceptance mode)!
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({
    bootId,
    config: `${DEVICE_COUNT}dev x ${DURATION_SEC}s (${DISPATCH_MODE}, midReconcile=${MID_RUN_RECONCILE})`,
    gatePassed,
    exitCode,
    gateFailures,
    confirmed: `${totalConfirmed}/${nominalExpected}`,
    pgPersisted: uniquePersistedInPg,
    wsTotal: wsStatsA.seen + wsStatsB.seen,
    schedLagP95: sLag.p95,
    srvPersistP95: `${sPerA.p95}/${sPerB.p95}`,
    pgPoolWaitP95: report.stageLatenciesMs.serverPgPoolWait?.waitMsP95 ?? null,
    pgTxP95: report.stageLatenciesMs.serverPgTx?.p95 ?? null,
    outboxDbMarkLagP95: report.stageLatenciesMs.serverOutboxDbMarkLag?.p95 ?? null,
    outboxProcessAckLagP95: report.stageLatenciesMs.serverOutboxProcessAckLag?.p95 ?? null,
    outboxWindowSharedSamples: report.stageLatenciesMs.serverOutboxLagComparisonWindow?.sharedSampleCount ?? null,
    wsP95: `${wsStatsA.latencyMs.p95}/${wsStatsB.latencyMs.p95}`,
    serverElLagP95: report.stageLatenciesMs.serverEventLoopLag?.p95 ?? null,
    loadGenElLagP95: loadGenEventLoopLagMs.p95,
    midRunReconcileQueryMs: midRunReconcileTimingsMs,
    outFile: OUT_FILE,
  }, null, 2));

  if (exitCode !== 0) {
    console.error(`PR44_PROFILER_STRICT_FAIL (exit=${exitCode}): ${JSON.stringify(gateFailures)}`);
    process.exit(exitCode);
  }
}

main().catch(err => {
  console.error("PR41_PROFILER_ERROR:", err);
  process.exit(1);
});
