#!/usr/bin/env node
/**
 * PR23 End-to-End Verification (R11 + R12):
 * HTTP Ingest -> Outbox -> Redpanda -> StreamEngineV2 -> SaverV2 -> PostgreSQL -> NestJS API/WSS -> Real Headless Chrome Dashboard & AI.
 *
 * Proves:
 * 1. R12: 3 one-hour-old storm backfill samples persist to telemetry_raw & latest_telemetry (isStale=true),
 *    appear with measurement timestamp + "Dữ liệu cũ" badge in Dashboard & AI, and trigger 0 live alerts.
 * 2. R11: 3 fresh RAIN -> 1 OPEN RAIN -> user ACK (status stays OPEN + ack_at set!) ->
 *    2 STORM (no escalation yet) -> 3rd STORM (RAIN CLOSED with LEVEL_CHANGED + preserved ack_at, STORM OPEN -> still <= 1 open!) ->
 *    2 NORMAL (STORM CLOSED with RECOVERED -> 0 OPEN alerts in PG, API, AI, and Dashboard DOM!).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WsClient = require('../../services/web-backend/node_modules/ws');

const API = process.env.API_BASE || 'http://127.0.0.1:18000';
const WEB = process.env.WEB_BASE || 'http://localhost:13000';
const WS_URL = process.env.WS_URL || 'ws://127.0.0.1:18000/ws';

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function reqJson(base, urlPath, opts = {}) {
  const res = await fetch(`${base}${urlPath}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const cookie = setCookie.map(c => c.split(';')[0]).join('; ');
  return { status: res.status, ok: res.ok, json, cookie };
}

async function pollUntil(fn, timeoutMs = 20000, intervalMs = 350, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastVal = null;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(lastVal)})`);
}

async function withChromePage(fn) {
  const port = 9362;
  const userDataDir = path.join(os.tmpdir(), `agrimind_chrome_pr23_${Date.now()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  const chrome = spawn(
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      '--window-size=1440,950',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  try {
    let target;
    for (let i = 0; i < 30; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find(t => t.type === 'page');
        if (target) break;
      } catch {}
      await sleep(300);
    }
    assert(target, 'Chrome CDP page not ready');

    const cdp = new globalThis.WebSocket(target.webSocketDebuggerUrl);
    await new Promise(r => cdp.addEventListener('open', r, { once: true }));
    let seq = 1;
    const pending = new Map();
    cdp.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        p(m.result);
      }
    });
    const send = (method, params = {}) =>
      new Promise(res => {
        const id = seq++;
        pending.set(id, res);
        cdp.send(JSON.stringify({ id, method, params }));
      });
    const evalJs = async expr =>
      (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }))?.result?.value;

    await send('Page.enable');
    try {
      return await fn({ send, evalJs });
    } finally {
      cdp.close();
    }
  } finally {
    chrome.kill();
    await sleep(300);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

async function main() {
  const tag = Date.now().toString(36);
  const email = `pr23_farmer_${tag}@agrimind.test`;
  const pass = 'Pr23StrongPass!2026';

  // 1. Register isolated tenant & provision farm/zone/device
  const reg = await reqJson(API, '/api/v1/auth/register', {
    method: 'POST',
    body: JSON.stringify({ name: `PR23 Farmer ${tag}`, email, password: pass }),
  });
  assert(reg.ok && reg.cookie, `Register failed: ${reg.status} ${JSON.stringify(reg.json)}`);
  const cookie = reg.cookie;
  const authHeaders = { Cookie: cookie };

  const farm = await reqJson(API, '/api/v2/farms', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ name: `Trại PR23 ${tag}` }),
  });
  assert(farm.ok, `Create farm failed: ${JSON.stringify(farm.json)}`);
  const farmId = farm.json.farmId;

  const zone = await reqJson(API, `/api/v2/farms/${farmId}/zones`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ name: 'Khu Thời Tiết A' }),
  });
  assert(zone.ok, `Create zone failed: ${JSON.stringify(zone.json)}`);
  const zoneId = zone.json.zoneId;

  const dev = await reqJson(API, '/api/v2/iot/devices', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      farmId,
      zoneId,
      displayCode: `WX-PR23-${tag}`,
      name: 'Trạm thời tiết kiểm chứng PR23',
      deviceType: 'WEATHER',
      protocol: 'https',
      sampleIntervalSec: 1,
      fieldMapping: { rainfall_mm_h: 'rainfall_mm_h', wind_speed_m_s: 'wind_speed_m_s' },
    }),
  });
  assert(dev.ok && dev.json.credential?.secret, `Create device failed: ${JSON.stringify(dev.json)}`);
  const deviceId = dev.json.device.deviceId;
  const apiKey = dev.json.credential.secret;
  const tenantId = dev.json.device.tenantId;

  // Open live tenant WS listener to confirm ALERT_V2 events
  const wsAlerts = [];
  const ws = new WsClient(WS_URL, { headers: { Cookie: cookie, Origin: WEB } });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS connect timeout')), 8000);
    ws.on('open', () => {
      clearTimeout(t);
      ws.send(JSON.stringify({ action: 'subscribe', sources: ['live'] }));
      resolve();
    });
    ws.on('error', reject);
  });
  ws.on('message', raw => {
    try {
      const m = JSON.parse(String(raw));
      if (m.type === 'ALERT_V2') wsAlerts.push(m.data);
    } catch {}
  });

  const sendReading = async (seq, measuredAtIso, metrics) => {
    const r = await reqJson(API, '/api/v2/iot/ingest', {
      method: 'POST',
      headers: { 'X-Device-Key': apiKey },
      body: JSON.stringify({
        boot_id: `boot-pr23-${tag}`,
        seq,
        measured_at: measuredAtIso,
        metrics,
      }),
    });
    assert(r.status === 202, `Ingest seq=${seq} failed: ${r.status} ${JSON.stringify(r.json)}`);
    return r.json;
  };

  // =========================================================================
  // PHASE 1 (R12): 3 one-hour-old STORM backfill readings -> 0 live alerts!
  // =========================================================================
  const staleBaseMs = Date.now() - 3600 * 1000;
  for (let i = 0; i < 3; i++) {
    await sendReading(i, new Date(staleBaseMs + i * 1000).toISOString(), {
      rainfall_mm_h: 42.0,
      wind_speed_m_s: 21.0,
    });
  }
  await sleep(3000);

  const latestAfterStale = await reqJson(API, '/api/v2/telemetry/latest?source=live', { headers: authHeaders });
  const devStale = (latestAfterStale.json.data || []).find(d => d.deviceId === deviceId);
  assert(devStale && devStale.isStale === true, `Expected isStale=true on stale backfill: ${JSON.stringify(devStale)}`);

  const alertsAfterStale = await reqJson(API, '/api/v2/alerts?source=live&limit=20', { headers: authHeaders });
  assert(
    (alertsAfterStale.json.data || []).length === 0,
    `R12 VIOLATION: Stale backfill created live alerts: ${JSON.stringify(alertsAfterStale.json.data)}`,
  );

  const aiAfterStale = await reqJson(API, '/api/v2/ai/ask', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ question: 'Thời tiết hiện tại ở khu thời tiết A thế nào?', fastOnly: true }),
  });
  assert(aiAfterStale.ok, `AI stale check failed: ${aiAfterStale.status}`);
  assert(
    String(aiAfterStale.json.answer_vi || '').includes('DỮ LIỆU CŨ'),
    `R12: AI answer must explicitly flag stale data: ${aiAfterStale.json.answer_vi}`,
  );
  assert(aiAfterStale.json.evidence?.devices?.[0]?.is_stale === true, 'AI evidence must mark is_stale=true');

  // Verify stale badge in Dashboard BEFORE live data arrives
  const browserCheck = await withChromePage(async ({ send, evalJs }) => {
    await send('Page.navigate', { url: `${WEB}/login` });
    await sleep(1500);
    await evalJs(`(async () => {
      await fetch('http://localhost:18000/api/v1/auth/login', {
        method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ email: ${JSON.stringify(email)}, password: ${JSON.stringify(pass)} })
      });
    })()`);
    await send('Page.navigate', { url: `${WEB}/` });

    const staleDom = await pollUntil(async () => {
      const ok = await evalJs(`Boolean(document.querySelector('[data-testid="device-stale-${deviceId}"]'))`);
      return ok ? true : null;
    }, 15000, 350, 'Dashboard stale badge on R12 backfill');
    const openCountDuringStale = await evalJs(`document.querySelector('[data-testid="open-alert-count"]')?.textContent?.trim()`);
    assert(openCountDuringStale === '0', `Expected 0 open alerts on Dashboard during stale backfill, got ${openCountDuringStale}`);

    // =========================================================================
    // PHASE 2 (R11): Live RAIN -> ACK -> 2 STORM -> 3rd STORM -> 2 NORMAL (live on Dashboard!)
    // =========================================================================
    const liveBaseMs = Date.now() - 10_000;
    let seq = 10;
    for (let i = 0; i < 3; i++) {
      await sendReading(seq++, new Date(liveBaseMs + i * 1000).toISOString(), {
        rainfall_mm_h: 35.0,
        wind_speed_m_s: 10.0,
      });
    }
    const rainOpen = await pollUntil(async () => {
      const r = await reqJson(API, '/api/v2/alerts?source=live&limit=20', { headers: authHeaders });
      const opens = (r.json.data || []).filter(a => a.status === 'OPEN');
      return opens.length === 1 && opens[0].signal_type === 'RAIN' ? opens[0] : null;
    }, 15000, 350, 'OPEN RAIN alert');

    // User ACKs RAIN alert -> status stays OPEN + ack_at set!
    const ackRes = await reqJson(API, `/api/v2/alerts/${rainOpen.alert_id}/ack`, {
      method: 'PATCH',
      headers: authHeaders,
    });
    assert(ackRes.ok && ackRes.json.status === 'OPEN' && ackRes.json.ack_at, `ACK broke OPEN status: ${JSON.stringify(ackRes.json)}`);

    // 2 STORM samples -> MUST NOT escalate yet!
    for (let i = 3; i < 5; i++) {
      await sendReading(seq++, new Date(liveBaseMs + i * 1000).toISOString(), {
        rainfall_mm_h: 35.0,
        wind_speed_m_s: 18.0,
      });
    }
    await sleep(2500);
    const midAlerts = await reqJson(API, '/api/v2/alerts?source=live&limit=20', { headers: authHeaders });
    const midOpens = (midAlerts.json.data || []).filter(a => a.status === 'OPEN');
    assert(
      midOpens.length === 1 && midOpens[0].signal_type === 'RAIN',
      `2 STORM samples prematurely escalated: ${JSON.stringify(midOpens)}`,
    );

    // 3rd STORM sample -> RAIN CLOSED (LEVEL_CHANGED, ack_at preserved!) + STORM OPEN (still 1 OPEN!)
    await sendReading(seq++, new Date(liveBaseMs + 5 * 1000).toISOString(), {
      rainfall_mm_h: 35.0,
      wind_speed_m_s: 18.0,
    });
    const afterEscalate = await pollUntil(async () => {
      const r = await reqJson(API, '/api/v2/alerts?source=live&limit=20', { headers: authHeaders });
      const rows = r.json.data || [];
      const opens = rows.filter(a => a.status === 'OPEN');
      const rainRow = rows.find(a => a.signal_type === 'RAIN');
      if (opens.length === 1 && opens[0].signal_type === 'STORM' && rainRow?.status === 'CLOSED') {
        return { rows, opens, rainRow, stormRow: opens[0] };
      }
      return null;
    }, 15000, 350, 'RAIN CLOSED (LEVEL_CHANGED) + STORM OPEN');

    assert(afterEscalate.rainRow.ack_at != null, `ACK lost on RAIN close: ${JSON.stringify(afterEscalate.rainRow)}`);
    assert(
      afterEscalate.rainRow.evidence_json?.close_reason === 'LEVEL_CHANGED',
      `Expected RAIN close_reason=LEVEL_CHANGED: ${JSON.stringify(afterEscalate.rainRow.evidence_json)}`,
    );

    // Verify Dashboard shows ONLY 1 open alert (STORM) before recovery!
    const domDuringStorm = await pollUntil(async () => {
      const openCnt = await evalJs(`document.querySelector('[data-testid="open-alert-count"]')?.textContent?.trim()`);
      const stormVis = await evalJs(`Boolean(document.querySelector('[data-testid="alert-open-STORM"]'))`);
      const rainOpenVis = await evalJs(`Boolean(document.querySelector('[data-testid="alert-open-RAIN"]'))`);
      if (openCnt === '1' && stormVis && !rainOpenVis) return { openCnt, stormVis, rainOpenVis };
      return null;
    }, 10000, 350, 'Dashboard showing ONLY STORM open');

    // 2 NORMAL samples -> STORM CLOSED (RECOVERED), 0 OPEN alerts total!
    for (let i = 6; i < 8; i++) {
      await sendReading(seq++, new Date(liveBaseMs + i * 1000).toISOString(), {
        rainfall_mm_h: 0.0,
        wind_speed_m_s: 0.0,
      });
    }
    const afterRecovery = await pollUntil(async () => {
      const r = await reqJson(API, '/api/v2/alerts?source=live&limit=20', { headers: authHeaders });
      const rows = r.json.data || [];
      const opens = rows.filter(a => a.status === 'OPEN' || a.status === 'ACKED');
      const stormRow = rows.find(a => a.signal_type === 'STORM');
      if (opens.length === 0 && stormRow?.status === 'CLOSED') {
        return { rows, opens, stormRow };
      }
      return null;
    }, 15000, 350, '0 OPEN alerts after recovery');

    assert(
      afterRecovery.stormRow.evidence_json?.close_reason === 'RECOVERED',
      `Expected STORM close_reason=RECOVERED: ${JSON.stringify(afterRecovery.stormRow.evidence_json)}`,
    );

    // Wait for Dashboard live update via ALERT_V2 WS -> 0 open alerts + both closed alerts in history!
    const finalDom = await pollUntil(async () => {
      const openCnt = await evalJs(`document.querySelector('[data-testid="open-alert-count"]')?.textContent?.trim()`);
      const noOpen = await evalJs(`Boolean(document.querySelector('[data-testid="no-open-alerts"]'))`);
      const closedRain = await evalJs(`Boolean(document.querySelector('[data-testid="alert-closed-RAIN"]'))`);
      const closedStorm = await evalJs(`Boolean(document.querySelector('[data-testid="alert-closed-STORM"]'))`);
      const panelText = await evalJs(`document.querySelector('[data-testid="alerts-panel"]')?.textContent || ""`);
      const devTime = await evalJs(`document.querySelector('[data-testid="device-time-${deviceId}"]')?.textContent?.trim() || ""`);
      if (openCnt === '0' && noOpen && closedRain && closedStorm) {
        return {
          openCnt,
          noOpen,
          closedRain,
          closedStorm,
          hasLevelChangedLabel: panelText.includes('Chuyển mức cảnh báo'),
          hasRecoveredLabel: panelText.includes('Đã hồi phục'),
          hasPreservedAckLabel: panelText.includes('Đã đọc'),
          deviceTimeText: devTime,
        };
      }
      return null;
    }, 12000, 350, 'Dashboard 0 open alerts & closed history');

    assert(finalDom.hasLevelChangedLabel, 'Dashboard missing LEVEL_CHANGED label');
    assert(finalDom.hasRecoveredLabel, 'Dashboard missing RECOVERED label');
    assert(finalDom.hasPreservedAckLabel, 'Dashboard missing preserved ACK badge');
    assert(finalDom.deviceTimeText.includes('Đo lúc:'), `Dashboard missing timestamp: ${finalDom.deviceTimeText}`);

    return { staleDom, openCountDuringStale, domDuringStorm, finalDom, afterEscalate, afterRecovery };
  });

  ws.close();

  const summary = {
    passed: true,
    verifiedAt: new Date().toISOString(),
    tenantId,
    deviceId,
    r12StaleBackfill: {
      sentSamples: 3,
      ageSec: devStale.ageSec,
      apiIsStale: devStale.isStale,
      dashboardShowedStaleBadge: browserCheck.staleDom,
      dashboardOpenAlertsDuringStale: browserCheck.openCountDuringStale,
      liveAlertsOpened: 0,
      aiFlaggedStale: true,
    },
    r11AlertLifecycle: {
      rainOpenedAndAckedWhileOpen: true,
      twoStormSamplesDidNotEscalate: true,
      rainClosedWithLevelChanged: browserCheck.afterEscalate.rainRow.evidence_json?.close_reason === 'LEVEL_CHANGED',
      rainAckPreservedAfterClose: Boolean(browserCheck.afterEscalate.rainRow.ack_at),
      dashboardDuringStorm: browserCheck.domDuringStorm,
      stormClosedWithRecovered: browserCheck.afterRecovery.stormRow.evidence_json?.close_reason === 'RECOVERED',
      finalOpenAlerts: browserCheck.afterRecovery.opens.length,
      finalRows: browserCheck.afterRecovery.rows.map(r => ({
        signal_type: r.signal_type,
        status: r.status,
        ack_at: Boolean(r.ack_at),
        close_reason: r.evidence_json?.close_reason || null,
      })),
      wsAlertEventsReceived: wsAlerts.map(a => ({
        action: a.action,
        signal_type: a.signal_type,
        close_reason: a.close_reason || null,
      })),
      dashboardFinalDom: browserCheck.finalDom,
    },
  };

  fs.mkdirSync('docs/testing/iot-v2/pr23', { recursive: true });
  fs.writeFileSync('docs/testing/iot-v2/pr23/pr23_e2e_evidence.json', JSON.stringify(summary, null, 2));
  console.log('✓ [PR23 E2E R11+R12 HTTP -> Stream -> PG -> WSS -> Real Chrome Dashboard & AI] PASS:');
  console.log(JSON.stringify(summary, null, 2));
}

main().catch(err => {
  console.error('✗ PR23 E2E FAILED:', err);
  process.exit(1);
});
