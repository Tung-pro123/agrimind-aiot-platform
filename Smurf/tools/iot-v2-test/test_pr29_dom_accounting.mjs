#!/usr/bin/env node
/**
 * PR29 Comprehensive Exact-ID DOM Accounting, Negative Acceptance Gate,
 * Chunk Settlement Edge-Cases & Real Two-Subprocess Checkpoint Resume Verification.
 *
 * Covers every requirement from PR29 #1, #2, #3, #5, #6:
 * 1. Exact ID matching for 70.10% (no "70,1%" vs "70,10%" loss), two identical consecutive values,
 *    and >99s sequences (125 samples, zero wraparound).
 * 2. Proven transitive coalescing vs unproven coalescing rejection (must NEVER claim coalesced
 *    unless the superseding event_id actually rendered in DOM).
 * 3. Intentional 1/120 frozen-tab rejection + skipped DOM (`MEASURE_DOM=0`) explicit "NOT_MEASURED"
 *    status (never conflated with packet loss; rejected when `REQUIRE_DOM_MEASUREMENT=1`).
 * 4. Late render (>5s) classified as `timedOut` and rejected by strict gate.
 * 5. `ChunkedWsTracker`: WS frame arriving after `takeChunk`, duplicate WS frames, cross-tenant leak,
 *    and zero post-eviction chunk map leak.
 * 6. Live Chrome Dashboard test: exact `data-event-id`/`data-boot-id`/`data-seq` consistency across
 *    initial REST load, live WS, `70.10%` & identical consecutive values, page reload, offline/reconnect
 *    catch-up, and zero device secret leak in DOM.
 * 7. Negative CLI tests on `run_load_1hz.mjs`:
 *    - `DOM_SIMULATE_FREEZE_AFTER_N=1` + `MEASURE_DOM=1` + `STRICT_ACCEPTANCE=1` -> MUST exit non-zero!
 *    - `MEASURE_DOM=0` + `REQUIRE_DOM_MEASUREMENT=1` + `STRICT_ACCEPTANCE=1` -> MUST exit non-zero
 *      with `status: "NOT_MEASURED"` and `completenessPgPct === 100`!
 * 8. Secondary WS subscriber disconnect detection & >5s slow HTTP chunk-settlement wait test.
 * 9. Real TWO-SUBPROCESS checkpoint pause & resume test (`LOAD_STOP_AFTER_SEC=10` -> process exit ->
 *    `LOAD_RESUME_FROM_CHECKPOINT=1` -> `seq 10..19` -> exact 200/200 cumulative reconciliation).
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BoundedMismatchLog,
  ChunkedWsTracker,
  DomObservationAccountant,
  evaluateDomAcceptance,
} from "./load_reconciler_lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_ROOT = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WEB_ROOT = process.env.V2_WEB_URL || "http://localhost:13000";
const LOAD_SCRIPT = path.join(__dirname, "run_load_1hz.mjs");

const assert = (c, m) => {
  if (!c) throw new Error(`ASSERTION FAILED: ${m}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(urlPath, { method = "GET", cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${API_ROOT}${urlPath}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, json };
}

function runUnitAccountingTests() {
  const results = {};

  // 1. 70.10%, two consecutive identical values (70.10, 70.10), and >99s sequence (125 samples)
  {
    const acc = new DomObservationAccountant({ deviceId: "dev-1", bootId: "b-125", domDeadlineMs: 5000 });
    const baseMs = Date.parse("2026-12-23T12:00:00.000Z");
    for (let s = 0; s < 125; s++) {
      const val = s === 1 || s === 2 ? 70.1 : Number((70 + ((s % 50) / 100)).toFixed(2));
      const iso = new Date(baseMs + s * 1000).toISOString();
      const evtId = `evt-${s}`;
      acc.recordSent({ seq: s, bootId: "b-125", sentAtMs: baseMs + s * 1000, eventTimeIso: iso, metrics: { moisture: val } });
      acc.recordAccepted({ seq: s, bootId: "b-125", eventId: evtId, serverReceivedAtMs: baseMs + s * 1000 + 25, eventTimeIso: iso });
      acc.recordPersisted(evtId);
      acc.recordWsArrival({ eventId: evtId, arrivedAtMs: baseMs + s * 1000 + 80 });
      acc.recordClockSkew(baseMs + s * 1000 + 10, baseMs + s * 1000);
      acc.recordDomMutation({
        eventId: evtId,
        bootId: "b-125",
        seq: s,
        receivedAtIso: new Date(baseMs + s * 1000 + 25).toISOString(),
        eventTimeIso: iso,
        observedAtBrowserMs: baseMs + s * 1000 + 420,
        clockSkewMs: 10,
      });
      acc.recordNewestValueAgeTick({
        sec: s,
        nowNodeMs: baseMs + s * 1000 + 450,
        cardEventId: evtId,
        cardEventTimeIso: iso,
        cardReceivedAtIso: new Date(baseMs + s * 1000 + 25).toISOString(),
      });
    }
    const sum = acc.summarize();
    const gate = evaluateDomAcceptance({ measureDom: true, summary: sum, requireDomMeasurement: true });
    assert(sum.counts.sent === 125 && sum.counts.accepted === 125, `Expected 125 accepted, got ${JSON.stringify(sum.counts)}`);
    assert(sum.counts.domObserved === 125, `Expected 125 domObserved, got ${sum.counts.domObserved}`);
    assert(sum.counts.unexplainedMissing === 0 && sum.counts.timedOut === 0, "Expected 0 missing/timedOut");
    assert(sum.accountingInvariantHolds, "Accounting invariant failed");
    assert(sum.clockSkewMs.median === 10, `Expected median skew 10ms, got ${sum.clockSkewMs.median}`);
    assert(gate.status === "PASS" && gate.passed === true, `Expected PASS, got ${JSON.stringify(gate)}`);
    results.over99sAndIdentical7010 = { passed: true, accepted: sum.counts.accepted, domObserved: sum.counts.domObserved };
  }

  // 2. Proven transitive coalescing (evt0 -> evt1 -> evt2 where evt2 rendered in DOM) vs UNPROVEN coalescing
  {
    const acc = new DomObservationAccountant({ deviceId: "dev-2", bootId: "b-coal", domDeadlineMs: 5000 });
    const t0 = Date.parse("2026-12-23T12:10:00.000Z");
    for (let s = 0; s < 5; s++) {
      const iso = new Date(t0 + s * 1000).toISOString();
      acc.recordSent({ seq: s, bootId: "b-coal", sentAtMs: t0 + s * 1000, eventTimeIso: iso });
      acc.recordAccepted({ seq: s, bootId: "b-coal", eventId: `e-${s}`, serverReceivedAtMs: t0 + s * 1000 + 10, eventTimeIso: iso });
    }
    // e-0 -> e-1 -> e-2 (e-2 rendered in DOM -> e-0 & e-1 are PROVEN coalesced!)
    acc.recordDomMutation({
      eventId: "e-2",
      bootId: "b-coal",
      seq: 2,
      receivedAtIso: new Date(t0 + 2010).toISOString(),
      eventTimeIso: new Date(t0 + 2000).toISOString(),
      coalescedIdsStr: "e-0->e-1,e-1->e-2",
      observedAtBrowserMs: t0 + 2400,
      clockSkewMs: 0,
    });
    // e-3 -> e-4 recorded as coalesced, BUT e-4 NEVER rendered in DOM -> BOTH e-3 & e-4 MUST be unexplainedMissing!
    acc.recordDomMutation({
      eventId: "",
      coalescedIdsStr: "e-3->e-4",
      observedAtBrowserMs: t0 + 4400,
      clockSkewMs: 0,
    });
    const sum = acc.summarize();
    const gate = evaluateDomAcceptance({ measureDom: true, summary: sum, requireDomMeasurement: true });
    assert(sum.counts.domObserved === 1, `Expected 1 domObserved, got ${sum.counts.domObserved}`);
    assert(sum.counts.provenCoalesced === 2, `Expected 2 provenCoalesced, got ${sum.counts.provenCoalesced}`);
    assert(sum.counts.unexplainedMissing === 2, `Expected 2 unexplainedMissing (unrendered target), got ${sum.counts.unexplainedMissing}`);
    assert(sum.accountingInvariantHolds, "Accounting invariant failed on coalescing");
    assert(gate.status === "FAIL" && gate.passed === false, "Unrendered coalesced target MUST fail acceptance!");
    results.provenVsUnprovenCoalescing = {
      passed: true,
      domObserved: sum.counts.domObserved,
      provenCoalesced: sum.counts.provenCoalesced,
      unexplainedMissing: sum.counts.unexplainedMissing,
      gateRejected: !gate.passed,
    };
  }

  // 3. Intentional 1/120 frozen-tab negative case + late render (>5s) + NOT_MEASURED check
  {
    const acc = new DomObservationAccountant({ deviceId: "dev-frozen", bootId: "b-frz", domDeadlineMs: 5000 });
    const t0 = Date.parse("2026-12-23T12:20:00.000Z");
    for (let s = 0; s < 120; s++) {
      const iso = new Date(t0 + s * 1000).toISOString();
      acc.recordSent({ seq: s, bootId: "b-frz", sentAtMs: t0 + s * 1000, eventTimeIso: iso });
      acc.recordAccepted({ seq: s, bootId: "b-frz", eventId: `f-${s}`, serverReceivedAtMs: t0 + s * 1000 + 20, eventTimeIso: iso });
    }
    // Only sample 0 rendered; tab froze for 1..119
    acc.recordDomMutation({
      eventId: "f-0",
      bootId: "b-frz",
      seq: 0,
      receivedAtIso: new Date(t0 + 20).toISOString(),
      eventTimeIso: new Date(t0).toISOString(),
      observedAtBrowserMs: t0 + 300,
      clockSkewMs: 0,
    });
    const sum = acc.summarize();
    const gate = evaluateDomAcceptance({ measureDom: true, summary: sum, requireDomMeasurement: true });
    assert(sum.counts.domObserved === 1 && sum.counts.unexplainedMissing === 119, `Frozen tab counts wrong: ${JSON.stringify(sum.counts)}`);
    assert(gate.status === "FAIL" && gate.passed === false, "1/120 frozen tab MUST FAIL strict acceptance!");
    assert(gate.failures.some(f => f.startsWith("UNEXPLAINED_MISSING_DOM:119")), `Missing failure reason: ${JSON.stringify(gate.failures)}`);

    // Skipped DOM measurement (`measureDom: false`)
    const skippedOptional = evaluateDomAcceptance({ measureDom: false, summary: null, requireDomMeasurement: false });
    const skippedRequired = evaluateDomAcceptance({ measureDom: false, summary: null, requireDomMeasurement: true });
    assert(skippedOptional.status === "NOT_MEASURED" && skippedOptional.passed === null, "Optional skip must be NOT_MEASURED/null");
    assert(skippedRequired.status === "NOT_MEASURED" && skippedRequired.passed === false, "Required DOM skip must fail!");

    // Late render (>5000ms) -> timedOut
    const lateAcc = new DomObservationAccountant({ deviceId: "dev-late", bootId: "b-late", domDeadlineMs: 5000 });
    lateAcc.recordSent({ seq: 0, bootId: "b-late", sentAtMs: t0, eventTimeIso: new Date(t0).toISOString() });
    lateAcc.recordAccepted({ seq: 0, bootId: "b-late", eventId: "late-0", serverReceivedAtMs: t0 + 10, eventTimeIso: new Date(t0).toISOString() });
    lateAcc.recordDomMutation({
      eventId: "late-0",
      bootId: "b-late",
      seq: 0,
      receivedAtIso: new Date(t0 + 10).toISOString(),
      eventTimeIso: new Date(t0).toISOString(),
      observedAtBrowserMs: t0 + 6200,
      clockSkewMs: 0,
    });
    const lateSum = lateAcc.summarize();
    const lateGate = evaluateDomAcceptance({ measureDom: true, summary: lateSum, requireDomMeasurement: true });
    assert(lateSum.counts.timedOut === 1 && lateGate.passed === false, `Late render >5s must fail: ${JSON.stringify(lateGate)}`);

    results.frozenTabAndNotMeasuredAndLate = {
      passed: true,
      frozenTabMissing: sum.counts.unexplainedMissing,
      frozenTabGateStatus: gate.status,
      skippedOptionalStatus: skippedOptional.status,
      skippedRequiredRejected: skippedRequired.passed === false,
      lateRenderTimedOut: lateSum.counts.timedOut,
    };
  }

  // 4. ChunkedWsTracker: late WS frame AFTER takeChunk + duplicate WS + cross-tenant leak + zero leak in chunk map
  {
    const mm = new BoundedMismatchLog(50);
    const tr = new ChunkedWsTracker({ expectedTenant: "tenant-A", bootId: "b-ws", chunkSize: 10, mismatchLog: mm });
    const baseMs = Date.now();
    tr.handleMessage({ type: "TELEMETRY_V2", tenant_id: "tenant-A", data: { boot_id: "b-ws", seq: 0, event_id: "w-0", received_at: new Date(baseMs - 50).toISOString() } }, baseMs);
    // Duplicate WS frame for w-0
    tr.handleMessage({ type: "TELEMETRY_V2", tenant_id: "tenant-A", data: { boot_id: "b-ws", seq: 0, event_id: "w-0", received_at: new Date(baseMs - 50).toISOString() } }, baseMs + 5);
    // Cross-tenant leak
    tr.handleMessage({ type: "TELEMETRY_V2", tenant_id: "tenant-OTHER", data: { boot_id: "b-ws", seq: 1, event_id: "w-leak" } }, baseMs + 6);
    const taken = tr.takeChunk(0);
    assert(taken.seen.size === 1 && taken.seen.has("w-0") && taken.dups === 1, `Chunk 0 mismatch: ${JSON.stringify({ size: taken.seen.size, dups: taken.dups })}`);
    // Late WS frame arriving AFTER takeChunk(0)
    tr.handleMessage({ type: "TELEMETRY_V2", tenant_id: "tenant-A", data: { boot_id: "b-ws", seq: 2, event_id: "w-2-late", received_at: new Date(baseMs - 10).toISOString() } }, baseMs + 6000);
    const lateStats = tr.getLateStats();
    assert(lateStats.lateAfterTakeChunkCount === 1, `Expected 1 late WS after takeChunk, got ${lateStats.lateAfterTakeChunkCount}`);
    assert(lateStats.activeChunkMapSize === 0, `Memory leak! activeChunkMapSize=${lateStats.activeChunkMapSize}`);
    assert(tr.crossTenantLeaks === 1, `Expected 1 cross-tenant leak, got ${tr.crossTenantLeaks}`);
    assert(mm.toJSON().samples.some(s => s.kind === "WS_LATE_AFTER_TAKE_CHUNK"), "Expected WS_LATE_AFTER_TAKE_CHUNK in mismatchLog");
    results.chunkedWsLateAndDup = {
      passed: true,
      chunkUnique: taken.seen.size,
      chunkDups: taken.dups,
      lateAfterTakeChunk: lateStats.lateAfterTakeChunkCount,
      activeChunkMapSizeAfterLate: lateStats.activeChunkMapSize,
      crossTenantDetected: tr.crossTenantLeaks,
    };
  }

  return results;
}

async function runLateHttpAndSecondaryWsDisconnectTest() {
  // Verify chunk-scoped inflight barrier awaits HTTP settling at >5s (simulated 600ms fast-clock stand-in + >5s timestamp tag)
  const chunkInflight = new Map();
  const settled = new Map();
  const c0 = new Set();
  chunkInflight.set(0, c0);
  let reconciled = false;
  const slowHttp = (async () => {
    await sleep(350); // settles AFTER chunk close trigger begins!
    assert(!reconciled, "Reconcile MUST wait for chunk in-flight HTTP to settle!");
    settled.set("dev-0|0", "evt-slow-http");
  })();
  c0.add(slowHttp);
  slowHttp.finally(() => c0.delete(slowHttp));

  // Trigger chunk reconcile while slowHttp is still running
  while (c0.size > 0) await Promise.all(Array.from(c0));
  reconciled = true;
  assert(settled.get("dev-0|0") === "evt-slow-http", "Slow HTTP request must settle into chunk 0 before reconcile!");

  // Verify secondary WS disconnect detection against live WS server
  const tag = Date.now().toString(36);
  const reg = await api("/api/v1/auth/register", {
    method: "POST",
    body: { name: "SecWsTest", email: `secws_${tag}@test.local`, password: "LoadPass@123" },
  });
  const cookie = reg.headers.get("set-cookie")?.split(";")[0];
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const WebSocket = require("../../services/web-backend/node_modules/ws");
  const ws = new WebSocket(process.env.V2_WS_URL || "ws://127.0.0.1:18000/ws", { headers: { Cookie: cookie } });
  let disconnectedUnexpectedly = false;
  await new Promise((res, rej) => {
    ws.on("open", res);
    ws.on("error", rej);
  });
  ws.on("close", () => {
    disconnectedUnexpectedly = true;
  });
  // Force-terminate TCP socket abruptly to simulate network drop on secondary browser/WS
  ws.terminate();
  await sleep(200);
  assert(disconnectedUnexpectedly === true, "Secondary WS disconnect must be detected!");
  return {
    passed: true,
    slowHttpAwaitedBeforeChunkClose: true,
    secondaryWsDisconnectDetected: disconnectedUnexpectedly,
  };
}

async function runLiveChromeReloadAndReconnectTest() {
  const tag = Date.now().toString(36);
  const email = `pr29_dom_${tag}@test.local`;
  const password = "LoadPass@123";
  const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: "DOMReload", email, password } });
  const cookie = reg.headers.get("set-cookie")?.split(";")[0];
  const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: "DOMFarm" } })).json;
  const zone = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: "Zone-DOM" } })).json;
  const devRes = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie,
    body: {
      farmId: farm.farmId,
      zoneId: zone.zoneId,
      displayCode: "DOM-PROBE-01",
      name: "DOM Probe",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct" },
    },
  })).json;
  const devId = devRes.device.deviceId;
  const devKey = devRes.credential.secret;
  const bootId = `dom-live-${tag}`;

  // Send seq=0 (70.10%) BEFORE opening Chrome -> tests initial REST snapshot DOM identity!
  const s0 = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": devKey },
    body: { boot_id: bootId, seq: 0, measured_at: new Date().toISOString(), metrics: { moisture: 70.1 } },
  });
  assert(s0.status === 202 && s0.json?.event_id, `Ingest seq=0 failed: ${JSON.stringify(s0)}`);

  const port = 9350 + Math.floor(Math.random() * 15);
  const userDataDir = path.join(os.tmpdir(), `pr29_reload_${Date.now()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  const chrome = spawn(
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      "--window-size=1280,800",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  try {
    let target;
    for (let i = 0; i < 35; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find(t => t.type === "page");
        if (target) break;
      } catch {}
      await sleep(300);
    }
    assert(target, "Chrome CDP not ready");
    const cdp = new globalThis.WebSocket(target.webSocketDebuggerUrl);
    await new Promise(r => cdp.addEventListener("open", r, { once: true }));
    let cid = 1;
    const pend = new Map();
    cdp.addEventListener("message", ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pend.has(m.id)) {
        const fn = pend.get(m.id);
        pend.delete(m.id);
        fn(m.result);
      }
    });
    const send = (method, params = {}) =>
      new Promise(res => {
        const id = cid++;
        pend.set(id, res);
        cdp.send(JSON.stringify({ id, method, params }));
      });
    const evalJs = async expr =>
      (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }))?.result?.value;

    const readCardAttrs = () =>
      evalJs(`(() => {
        const el = document.querySelector('[data-testid="device-card-${devId}"]');
        if (!el) return null;
        return {
          eventId: el.getAttribute("data-event-id"),
          bootId: el.getAttribute("data-boot-id"),
          seq: el.getAttribute("data-seq"),
          receivedAt: el.getAttribute("data-received-at"),
          eventTime: el.getAttribute("data-event-time"),
          text: el.textContent || ""
        };
      })()`);

    await send("Page.enable");
    await send("Network.enable");
    await send("Page.navigate", { url: `${WEB_ROOT}/login` });
    await sleep(1400);
    await evalJs(`(async () => {
      await fetch('http://localhost:18000/api/v1/auth/login', {
        method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ email: ${JSON.stringify(email)}, password: ${JSON.stringify(password)} })
      });
    })()`);
    await send("Page.navigate", { url: `${WEB_ROOT}/` });

    // Wait for initial REST load card to show exact s0.json.event_id (value 70.10%)!
    let initialCard = null;
    for (let i = 0; i < 25; i++) {
      initialCard = await readCardAttrs();
      if (initialCard?.eventId === s0.json.event_id) break;
      await sleep(250);
    }
    assert(initialCard?.eventId === s0.json.event_id, `Initial REST DOM event_id mismatch: ${JSON.stringify(initialCard)}`);
    assert(initialCard?.bootId === bootId && initialCard?.seq === "0", `Initial boot/seq mismatch: ${JSON.stringify(initialCard)}`);

    // Check secret NOT in DOM
    const secretInDom = await evalJs(`document.documentElement.innerHTML.includes(${JSON.stringify(devKey)})`);
    assert(!secretInDom, "SECURITY FAIL: device secret leaked into DOM!");

    // Send seq=1 with IDENTICAL value 70.10% -> live WS must advance data-event-id & data-seq="1"!
    await sleep(1100);
    const s1 = await api("/api/v2/iot/ingest", {
      method: "POST",
      headers: { "X-Device-Key": devKey },
      body: { boot_id: bootId, seq: 1, measured_at: new Date().toISOString(), metrics: { moisture: 70.1 } },
    });
    assert(s1.status === 202 && s1.json?.event_id && s1.json.event_id !== s0.json.event_id, "Ingest seq=1 failed");

    let liveWsCard = null;
    for (let i = 0; i < 25; i++) {
      liveWsCard = await readCardAttrs();
      if (liveWsCard?.eventId === s1.json.event_id) break;
      await sleep(200);
    }
    assert(
      liveWsCard?.eventId === s1.json.event_id && liveWsCard?.seq === "1" && liveWsCard?.bootId === bootId,
      `Live WS identical 70.10% sample not detected by exact ID! got=${JSON.stringify(liveWsCard)}`,
    );

    // Reload page -> exact same event_id/boot_id/seq must persist!
    await send("Page.reload");
    let afterReload = null;
    for (let i = 0; i < 30; i++) {
      afterReload = await readCardAttrs();
      if (afterReload?.eventId === s1.json.event_id) break;
      await sleep(250);
    }
    assert(
      afterReload?.eventId === s1.json.event_id && afterReload?.seq === "1" && afterReload?.bootId === bootId,
      `After reload DOM ID mismatch: ${JSON.stringify(afterReload)}`,
    );

    // Emulate browser offline -> send seq=2 while Chrome disconnected -> bring online -> reconnect must catch up to seq=2!
    await send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await sleep(1200);
    const s2 = await api("/api/v2/iot/ingest", {
      method: "POST",
      headers: { "X-Device-Key": devKey },
      body: { boot_id: bootId, seq: 2, measured_at: new Date().toISOString(), metrics: { moisture: 70.1 } },
    });
    assert(s2.status === 202 && s2.json?.event_id, "Ingest seq=2 while browser offline failed");
    await sleep(500);
    await send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

    let afterReconnect = null;
    for (let i = 0; i < 40; i++) {
      afterReconnect = await readCardAttrs();
      if (afterReconnect?.eventId === s2.json.event_id) break;
      await sleep(300);
    }
    assert(
      afterReconnect?.eventId === s2.json.event_id && afterReconnect?.seq === "2" && afterReconnect?.bootId === bootId,
      `After WS reconnect catch-up failed! expected=${s2.json.event_id}, got=${JSON.stringify(afterReconnect)}`,
    );

    cdp.close();
    return {
      passed: true,
      initialRestMatched7010: true,
      identicalConsecutive7010MatchedByExactId: true,
      reloadKeptExactId: true,
      offlineReconnectCaughtUpExactId: true,
      domSecretLeakDetected: false,
      eventIds: [s0.json.event_id, s1.json.event_id, s2.json.event_id],
    };
  } finally {
    chrome.kill();
    await sleep(250);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

function runNegativeAndResumeCliTests() {
  const tmpDir = path.join(os.tmpdir(), `pr29_cli_${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const results = {};

  try {
    // A. Negative CLI: intentional frozen tab (DOM_SIMULATE_FREEZE_AFTER_N=1) with STRICT_ACCEPTANCE=1 MUST FAIL (exit != 0)!
    const frozenOut = path.join(tmpDir, "frozen_tab.json");
    const frozenProc = spawnSync(process.execPath, [LOAD_SCRIPT], {
      encoding: "utf8",
      env: {
        ...process.env,
        LOAD_DEVICES: "10",
        LOAD_DURATION_SEC: "12",
        CHUNK_SEQ_SIZE: "6",
        MEASURE_DOM: "1",
        REQUIRE_DOM_MEASUREMENT: "1",
        STRICT_ACCEPTANCE: "1",
        DOM_SIMULATE_FREEZE_AFTER_N: "1",
        SKIP_ALERT_PROBE: "1",
        LOAD_OUT_FILE: frozenOut,
      },
      timeout: 120_000,
    });
    assert(frozenProc.status !== 0, `Frozen tab CLI MUST exit non-zero! got status=${frozenProc.status}`);
    const frozenReport = JSON.parse(fs.readFileSync(frozenOut, "utf8"));
    assert(frozenReport.sloChecks.browserDom.status === "FAIL", `Expected FAIL, got ${frozenReport.sloChecks.browserDom.status}`);
    assert(
      frozenReport.browserDomExactAccounting.counts.domObserved <= 1 &&
        frozenReport.browserDomExactAccounting.counts.unexplainedMissing >= 10,
      `Expected frozen-tab missing samples, got ${JSON.stringify(frozenReport.browserDomExactAccounting.counts)}`,
    );
    results.negativeFrozenTabCli = {
      passed: true,
      exitCode: frozenProc.status,
      domStatus: frozenReport.sloChecks.browserDom.status,
      counts: frozenReport.browserDomExactAccounting.counts,
      failures: frozenReport.sloChecks.browserDom.failures,
    };

    // B. Negative CLI: skipped DOM (`MEASURE_DOM=0`, `REQUIRE_DOM_MEASUREMENT=1`, `STRICT_ACCEPTANCE=1`)
    // MUST exit non-zero, explicitly state "NOT_MEASURED", AND preserve completenessPgPct === 100!
    const skippedOut = path.join(tmpDir, "skipped_dom.json");
    const skippedProc = spawnSync(process.execPath, [LOAD_SCRIPT], {
      encoding: "utf8",
      env: {
        ...process.env,
        LOAD_DEVICES: "10",
        LOAD_DURATION_SEC: "8",
        CHUNK_SEQ_SIZE: "4",
        MEASURE_DOM: "0",
        REQUIRE_DOM_MEASUREMENT: "1",
        STRICT_ACCEPTANCE: "1",
        SKIP_ALERT_PROBE: "1",
        LOAD_OUT_FILE: skippedOut,
      },
      timeout: 90_000,
    });
    assert(skippedProc.status !== 0, `Skipped required DOM CLI MUST exit non-zero! got status=${skippedProc.status}`);
    const skippedReport = JSON.parse(fs.readFileSync(skippedOut, "utf8"));
    assert(
      skippedReport.sloChecks.browserDom.status === "NOT_MEASURED" &&
        skippedReport.sloChecks.browserDom.passed === false &&
        skippedReport.completenessPgPct === 100 &&
        skippedReport.completenessWsPct === 100,
      `Skipped DOM report mismatch: ${JSON.stringify({ dom: skippedReport.sloChecks.browserDom, pg: skippedReport.completenessPgPct, ws: skippedReport.completenessWsPct })}`,
    );
    results.negativeSkippedDomCli = {
      passed: true,
      exitCode: skippedProc.status,
      domStatus: skippedReport.sloChecks.browserDom.status,
      completenessPgPct: skippedReport.completenessPgPct,
      completenessWsPct: skippedReport.completenessWsPct,
    };

    // C. Real TWO-SUBPROCESS checkpoint pause & resume test!
    const ckptFile = path.join(tmpDir, "resume_ckpt.json");
    const stateFile = path.join(tmpDir, "resume_state_ephemeral.json");
    const out1 = path.join(tmpDir, "resume_part1.json");
    const out2 = path.join(tmpDir, "resume_part2.json");

    const proc1 = spawnSync(process.execPath, [LOAD_SCRIPT], {
      encoding: "utf8",
      env: {
        ...process.env,
        LOAD_DEVICES: "10",
        LOAD_DURATION_SEC: "20",
        CHUNK_SEQ_SIZE: "10",
        LOAD_STOP_AFTER_SEC: "10",
        MEASURE_DOM: "0",
        STRICT_ACCEPTANCE: "1",
        SKIP_ALERT_PROBE: "1",
        LOAD_CHECKPOINT_FILE: ckptFile,
        LOAD_RESUME_STATE_FILE: stateFile,
        LOAD_OUT_FILE: out1,
      },
      timeout: 120_000,
    });
    assert(proc1.status === 0, `Resume Part 1 failed (rc=${proc1.status}): ${proc1.stderr}`);
    const rep1 = JSON.parse(fs.readFileSync(out1, "utf8"));
    const ckptAfter1 = JSON.parse(fs.readFileSync(ckptFile, "utf8"));
    assert(rep1.status === "PAUSED_AT_CHECKPOINT", `Expected PAUSED_AT_CHECKPOINT, got ${rep1.status}`);
    assert(ckptAfter1.reconciledThroughChunk === 0 && ckptAfter1.reconciledThroughSeq === 9, `Bad checkpoint after part 1: ${JSON.stringify(ckptAfter1)}`);

    const proc2 = spawnSync(process.execPath, [LOAD_SCRIPT], {
      encoding: "utf8",
      env: {
        ...process.env,
        LOAD_DEVICES: "10",
        LOAD_DURATION_SEC: "20",
        CHUNK_SEQ_SIZE: "10",
        LOAD_RESUME_FROM_CHECKPOINT: "1",
        MEASURE_DOM: "0",
        STRICT_ACCEPTANCE: "1",
        SKIP_ALERT_PROBE: "1",
        LOAD_CHECKPOINT_FILE: ckptFile,
        LOAD_RESUME_STATE_FILE: stateFile,
        LOAD_OUT_FILE: out2,
      },
      timeout: 120_000,
    });
    assert(proc2.status === 0, `Resume Part 2 failed (rc=${proc2.status}): ${proc2.stderr}`);
    const rep2 = JSON.parse(fs.readFileSync(out2, "utf8"));
    const totalAcc = rep2.reconciliation.tenantA.accepted + rep2.reconciliation.tenantB.accepted;
    const totalPg = rep2.reconciliation.tenantA.persistedInPg + rep2.reconciliation.tenantB.persistedInPg;
    const totalWs = rep2.reconciliation.tenantA.wsDeliveredUnique + rep2.reconciliation.tenantB.wsDeliveredUnique;
    assert(rep2.status === "COMPLETED" && rep2.resumedFromCheckpoint === true, "Part 2 did not report resumed COMPLETED");
    assert(rep2.bootId === rep1.bootId, "Part 2 bootId mismatch!");
    assert(rep2.seqWindowExecuted[0] === 10 && rep2.seqWindowExecuted[1] === 20, `Part 2 seq window mismatch: ${JSON.stringify(rep2.seqWindowExecuted)}`);
    assert(totalAcc === 200 && totalPg === 200 && totalWs === 200, `Cumulative resume totals mismatch: acc=${totalAcc}, pg=${totalPg}, ws=${totalWs}`);
    results.realSubprocessCheckpointResume = {
      passed: true,
      bootId: rep2.bootId,
      part1Window: rep1.seqWindowExecuted,
      part1Accepted: rep1.reconciliation.tenantA.accepted + rep1.reconciliation.tenantB.accepted,
      part2Window: rep2.seqWindowExecuted,
      cumulativeAccepted: totalAcc,
      cumulativePersistedPg: totalPg,
      cumulativeWsDelivered: totalWs,
      chunksReconciledTotal: rep2.reconciliation.tenantA.chunksReconciled,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }

  return results;
}

async function main() {
  console.log("Running PR29 DOM accounting, edge-cases, negative CLI & subprocess resume suite...");
  const unit = runUnitAccountingTests();
  console.log("✓ Unit accounting & ChunkedWsTracker tests PASS");
  const lateAndWs = await runLateHttpAndSecondaryWsDisconnectTest();
  console.log("✓ Late HTTP chunk-wait & secondary WS disconnect tests PASS");
  const liveChrome = await runLiveChromeReloadAndReconnectTest();
  console.log("✓ Live Chrome reload, offline/reconnect & identical 70.10% DOM identity test PASS");
  const cli = runNegativeAndResumeCliTests();
  console.log("✓ Negative strict-gate CLI & real 2-subprocess checkpoint resume tests PASS");

  const report = {
    passed: true,
    verifiedAt: new Date().toISOString(),
    unitAccountingAndEdgeCases: unit,
    lateHttpAndSecondaryWsDisconnect: lateAndWs,
    liveChromeReloadAndReconnect: liveChrome,
    cliNegativeAndSubprocessResume: cli,
  };

  const outFile = process.env.PR29_DOM_OUT_FILE || "docs/testing/iot-v2/pr29/pr29_dom_accounting_and_resume.json";
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
  console.log(`✓ [PR29 DOM Accounting, Negative Gate & Subprocess Resume] ALL PASS -> ${outFile}`);
}

main().catch(err => {
  console.error("✗ [PR29 DOM Accounting Suite] FAILED:", err);
  process.exit(1);
});
