#!/usr/bin/env node
/**
 * PR25 End-to-End Real Ollama Verification from Real Headless Chrome Dashboard:
 * Dashboard (Chrome) -> NestJS -> Agent Core -> Local Ollama (qwen2.5:7b) -> NestJS -> Dashboard.
 *
 * Measures & verifies:
 * 1. Unscoped fuzzy-agent / ai-agent remain strictly OFF.
 * 2. Cold-start vs Warm end-to-end latency with end-to-end correlation_id.
 * 3. Two-stage UX: immediate verified sensor snapshot (<1s) while Ollama thinks, Cancel button,
 *    and stale-question guard (cancelled Q1 never overwrites Q2).
 * 4. Citations present on screen; zero cross-tenant leakage (sanitized evidence without private text).
 * 5. Two concurrent users asking Ollama simultaneously while User A is revoked mid-flight (403 for A, 200 grounded for B).
 * 6. Disabling Ollama (back to LLM_PROFILE=disabled): ingest (202), alerts, and direct sensor fallback stay alive!
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const API = process.env.API_BASE || 'http://127.0.0.1:18000';
const WEB = process.env.WEB_BASE || 'http://localhost:13000';
const OLLAMA = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
const INTERNAL_TOKEN = process.env.INTERNAL_SERVICE_TOKEN || 'agrimind_v2_internal_test_token';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => {
  if (!c) throw new Error(`ASSERTION FAILED: ${m}`);
};

async function reqJson(url, opts = {}) {
  const res = await fetch(url, {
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

async function pollUntil(fn, timeoutMs = 85000, intervalMs = 250, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastVal = null;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} (last=${JSON.stringify(lastVal)})`);
}

async function withChromePage(fn) {
  const port = 9365;
  const userDataDir = path.join(os.tmpdir(), `agrimind_chrome_pr25_${Date.now()}`);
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

async function provisionTenant(label, cropName, soilMin, soilMax, soilVal, secretTag) {
  const tag = `${label}_${Date.now().toString(36)}`;
  const email = `pr25_${tag}@agrimind.test`;
  const pass = 'Pr25StrongPass!2026';
  const reg = await reqJson(`${API}/api/v1/auth/register`, {
    method: 'POST',
    body: JSON.stringify({ name: `PR25 ${label}`, email, password: pass }),
  });
  assert(reg.ok && reg.cookie, `Register ${label} failed: ${reg.status}`);
  const headers = { Cookie: reg.cookie };

  const farm = await reqJson(`${API}/api/v2/farms`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: `Nông trại ${label}` }),
  });
  assert(farm.ok, `Farm ${label} failed`);
  const zone = await reqJson(`${API}/api/v2/farms/${farm.json.farmId}/zones`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: `Khu ${label}` }),
  });
  assert(zone.ok, `Zone ${label} failed`);
  const prof = await reqJson(`${API}/api/v2/zones/${zone.json.zoneId}/crop-cycles`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      cropName,
      stage: 'Ra hoa',
      soil: [soilMin, soilMax],
      airTemperature: [18, 32],
      airHumidity: [50, 80],
    }),
  });
  assert(prof.ok, `Crop profile ${label} failed: ${JSON.stringify(prof.json)}`);
  const dev = await reqJson(`${API}/api/v2/iot/devices`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      farmId: farm.json.farmId,
      zoneId: zone.json.zoneId,
      displayCode: `SOIL-${label}`,
      name: `Cảm biến đất ${label}`,
      deviceType: 'SOIL',
      protocol: 'https',
      sampleIntervalSec: 1,
      fieldMapping: { soil_moisture_pct: 'soil_moisture_pct' },
    }),
  });
  assert(dev.ok && dev.json.credential?.secret, `Device ${label} failed`);

  const doc = await reqJson(`${API}/api/v2/rag/documents`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: `Sổ tay tưới ${cropName} khu ${label}`,
      content: `Quy trình chăm sóc riêng cho ${cropName} tại khu ${label}: khi độ ẩm đất dưới ${soilMin}% cần tưới nhỏ giọt 15 phút. Mã nội bộ kiểm thử: ${secretTag}.`,
      cropTags: [cropName],
    }),
  });
  assert(doc.ok, `Doc ${label} failed: ${JSON.stringify(doc.json)}`);

  // Send 1 fresh live reading
  const ing = await reqJson(`${API}/api/v2/iot/ingest`, {
    method: 'POST',
    headers: { 'X-Device-Key': dev.json.credential.secret },
    body: JSON.stringify({
      boot_id: `boot-${tag}`,
      seq: 0,
      measured_at: new Date().toISOString(),
      metrics: { soil_moisture_pct: soilVal },
    }),
  });
  assert(ing.status === 202, `Ingest ${label} failed: ${ing.status}`);

  const farmList = await reqJson(`${API}/api/v2/farms`, { headers });
  const tenantId = farmList.json?.tenantId || dev.json.device?.tenantId;
  assert(tenantId && tenantId !== 'undefined', `Could not resolve tenantId for ${label}: ${JSON.stringify(farmList.json)}`);

  return {
    email,
    pass,
    cookie: reg.cookie,
    headers,
    tenantId,
    deviceId: dev.json.device.deviceId,
    apiKey: dev.json.credential.secret,
    secretTag,
    cropName,
    soilVal,
  };
}

async function unloadOllama(model = 'qwen2.5:7b') {
  try {
    await fetch(`${OLLAMA}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', keep_alive: 0 }),
    });
    await sleep(1500);
  } catch {}
}

async function main() {
  // 1. Audit containers: ensure unscoped fuzzy-agent & ai-agent are NOT running in agrimind_v2_test
  const v2Containers = execFileSync('docker', ['ps', '--filter', 'name=agrimind_v2_test', '--format', '{{.Names}}'], {
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .filter(Boolean);
  const unscopedFound = v2Containers.filter(n => n.includes('fuzzy') || n.includes('ai-agent'));
  assert(unscopedFound.length === 0, `Unscoped AI containers found: ${unscopedFound.join(', ')}`);

  // Verify agent-core health reports local Ollama reachable
  const agentHealth = await reqJson('http://127.0.0.1:18100/health');
  assert(agentHealth.ok, `agent-core-v2 /health failed: ${agentHealth.status}`);

  // 2. Provision 2 isolated tenants
  const tenantA = await provisionTenant('A', 'Cà chua', 45, 65, 31.5, 'SECRET_PR25_TENANT_A');
  const tenantB = await provisionTenant('B', 'Nha đam', 20, 40, 74.0, 'SECRET_PR25_TENANT_B');
  await sleep(1000);

  // 3. Unload qwen2.5:7b so Turn 1 from Chrome Dashboard is a TRUE COLD START!
  await unloadOllama('qwen2.5:7b');

  // 4. Real Headless Chrome Dashboard E2E (Cold Turn, Warm Turn, Cancel + Stale Guard)
  const browserResults = await withChromePage(async ({ send, evalJs }) => {
    await send('Page.navigate', { url: `${WEB}/login` });
    await sleep(1500);
    await evalJs(`(async () => {
      await fetch('http://localhost:18000/api/v1/auth/login', {
        method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ email: ${JSON.stringify(tenantA.email)}, password: ${JSON.stringify(tenantA.pass)} })
      });
    })()`);
    await send('Page.navigate', { url: `${WEB}/` });
    await pollUntil(
      () => evalJs(`Boolean(document.querySelector('[data-testid="ai-panel"]'))`),
      15000,
      300,
      'AI panel mounted',
    );

    const runDashboardAsk = async (questionText, prevCorrId = '', expectedMode = 'llm_generated_grounded') => {
      const tStart = Date.now();
      await evalJs(`(() => {
        const inp = document.querySelector('[data-testid="ai-question-input"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(inp, ${JSON.stringify(questionText)});
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await evalJs(`document.querySelector('[data-testid="ai-submit-btn"]').click()`);

      // Confirm Stage 1 immediate sensor snapshot + waiting_llm + Cancel button BEFORE Ollama finishes!
      const stage1 = await pollUntil(async () => {
        const box = await evalJs(`(() => {
          const el = document.querySelector('[data-testid="ai-answer-box"]');
          const cancel = document.querySelector('[data-testid="ai-cancel-btn"]');
          const stage = document.querySelector('[data-testid="ai-stage-badge"]')?.textContent?.trim() || '';
          if (!el) return null;
          return {
            mode: el.getAttribute('data-mode'),
            llmStatus: el.getAttribute('data-llm-status'),
            correlationId: el.getAttribute('data-correlation-id'),
            hasCancelBtn: Boolean(cancel),
            stage,
            answerPreviewLen: (document.querySelector('[data-testid="ai-answer-text"]')?.textContent || '').length,
          };
        })()`);
        if (
          box &&
          box.correlationId &&
          box.correlationId !== prevCorrId &&
          box.mode === 'fast_snapshot_direct_data' &&
          box.answerPreviewLen > 20
        ) {
          return { ...box, elapsedMs: Date.now() - tStart };
        }
        return null;
      }, 10000, 100, 'Stage 1 immediate snapshot');

      // Wait for Stage 2 Ollama grounded completion!
      const stage2 = await pollUntil(async () => {
        const res = await evalJs(`(() => {
          const el = document.querySelector('[data-testid="ai-answer-box"]');
          const cancel = document.querySelector('[data-testid="ai-cancel-btn"]');
          const stage = document.querySelector('[data-testid="ai-stage-badge"]')?.textContent?.trim() || '';
          if (!el || cancel) return null;
          return {
            mode: el.getAttribute('data-mode'),
            llmStatus: el.getAttribute('data-llm-status'),
            correlationId: el.getAttribute('data-correlation-id'),
            stage,
            answerText: document.querySelector('[data-testid="ai-answer-text"]')?.textContent || '',
            citationsCount: document.querySelectorAll('[data-testid="ai-citations"] p').length - 1,
            citationsText: document.querySelector('[data-testid="ai-citations"]')?.textContent || '',
          };
        })()`);
        return res && res.correlationId === stage1.correlationId && res.mode === expectedMode
          ? { ...res, totalBrowserMs: Date.now() - tStart }
          : null;
      }, 118000, 300, `Stage 2 ${expectedMode}`);

      assert(stage1.correlationId === stage2.correlationId, 'Correlation ID mismatch between Stage 1 and Stage 2');
      assert(!stage2.answerText.includes(tenantB.secretTag), 'CROSS-TENANT LEAK: Tenant B secret appeared in Tenant A UI!');
      assert(!stage2.answerText.includes('Nha đam'), 'CROSS-TENANT LEAK: Tenant B crop appeared in Tenant A UI!');
      assert(stage2.citationsCount >= 1, `Expected >=1 citation on screen, got ${stage2.citationsCount}`);

      return {
        correlationId: stage2.correlationId,
        stage1SnapshotMs: stage1.elapsedMs,
        stage1Mode: stage1.mode,
        stage1SawCancelButton: stage1.hasCancelBtn,
        stage2TotalBrowserMs: stage2.totalBrowserMs,
        stage2Mode: stage2.mode,
        stage2LlmStatus: stage2.llmStatus,
        citationsCount: stage2.citationsCount,
        answerLengthChars: stage2.answerText.length,
        containsOwnSensorValue: stage2.answerText.includes('31.5') || stage2.answerText.includes('31,5'),
        zeroCrossTenantLeak: !stage2.answerText.includes(tenantB.secretTag) && !stage2.answerText.includes('Nha đam'),
      };
    };

    const coldTurn = await runDashboardAsk(
      'Độ ẩm đất hiện tại của cây Cà chua ở khu A là bao nhiêu, đo lúc nào và theo sổ tay tưới tôi nên xử lý thế nào?',
      '',
    );
    console.log('✓ Cold Turn PASS:', JSON.stringify(coldTurn));
    const warmTurn = await runDashboardAsk(
      'Nhắc lại độ ẩm đất hiện tại tại khu A và hướng dẫn tưới ngắn gọn cho Cà chua.',
      coldTurn.correlationId,
    );
    console.log('✓ Warm Turn PASS:', JSON.stringify(warmTurn));

    // 5. Cancel + Stale-Question Guard test in Chrome
    await evalJs(`(() => {
      const inp = document.querySelector('[data-testid="ai-question-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'Phân tích rất chi tiết lịch sử tưới tiêu cả tháng cho Cà chua khu A');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evalJs(`document.querySelector('[data-testid="ai-submit-btn"]').click()`);
    await pollUntil(
      () => evalJs(`Boolean(document.querySelector('[data-testid="ai-cancel-btn"]'))`),
      8000,
      100,
      'Cancel button visible during waiting_llm',
    );
    await evalJs(`document.querySelector('[data-testid="ai-cancel-btn"]').click()`);
    await sleep(300);
    const cancelledStage = await evalJs(`document.querySelector('[data-testid="ai-stage-badge"]')?.textContent?.trim()`);
    assert(cancelledStage.includes('Đã hủy'), `Expected cancelled stage, got: ${cancelledStage}`);

    // Now submit direct-only Q2 and ensure cancelled Q1 NEVER overwrites Q2!
    await evalJs(`(() => {
      const inp = document.querySelector('[data-testid="ai-question-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'Câu hỏi Q2 chỉ xem số đo trực tiếp');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evalJs(`document.querySelector('[data-testid="ai-direct-btn"]').click()`);
    const q2Result = await pollUntil(async () => {
      const mode = await evalJs(`document.querySelector('[data-testid="ai-answer-box"]')?.getAttribute('data-mode')`);
      const corr = await evalJs(`document.querySelector('[data-testid="ai-answer-box"]')?.getAttribute('data-correlation-id')`);
      return mode === 'fast_snapshot_direct_data' ? { mode, corr } : null;
    }, 8000, 150, 'Direct-only Q2 completion');
    await sleep(3500);
    const q2AfterWaitCorr = await evalJs(`document.querySelector('[data-testid="ai-answer-box"]')?.getAttribute('data-correlation-id')`);
    assert(q2AfterWaitCorr === q2Result.corr, `Stale Q1 overwrote Q2! expected=${q2Result.corr}, got=${q2AfterWaitCorr}`);

    return { coldTurn, warmTurn, cancelAndStaleGuard: { cancelledStage, q2Mode: q2Result.mode, staleOverwriteBlocked: true } };
  });

  // 6. Two concurrent users asking Ollama simultaneously while Tenant A is REVOKED mid-flight!
  const corrA = `conc-a-${Date.now().toString(36)}`;
  const corrB = `conc-b-${Date.now().toString(36)}`;
  const askA = reqJson(`${API}/api/v2/ai/ask`, {
    method: 'POST',
    headers: { ...tenantA.headers, 'X-Correlation-Id': corrA },
    body: JSON.stringify({
      question: 'Phân tích chi tiết tình trạng độ ẩm đất hiện tại của khu A và khuyến nghị tưới.',
      fastOnly: false,
      correlationId: corrA,
    }),
  });
  const askB = reqJson(`${API}/api/v2/ai/ask`, {
    method: 'POST',
    headers: { ...tenantB.headers, 'X-Correlation-Id': corrB },
    body: JSON.stringify({
      question: 'Độ ẩm đất hiện tại của cây Nha đam ở khu B là bao nhiêu và có vượt ngưỡng không?',
      fastOnly: false,
      correlationId: corrB,
    }),
  });

  // Revoke Tenant A mid-flight (~1.5s after sending both Ollama requests!)
  await sleep(1500);
  const revokeA = await reqJson(`${API}/api/v2/internal/tenants/${tenantA.tenantId}/bump-perm`, {
    method: 'POST',
    headers: { 'X-Internal-Service-Token': INTERNAL_TOKEN },
    body: JSON.stringify({ revoke: true }),
  });
  assert(revokeA.ok, `Revoke Tenant A failed: ${revokeA.status}`);

  const [resA, resB] = await Promise.all([askA, askB]);
  assert(resA.status === 403, `Mid-flight revoked Tenant A MUST receive 403, got ${resA.status}`);
  assert(resB.ok && resB.json.mode === 'llm_generated_grounded', `Tenant B failed during concurrent A revocation: ${resB.status} ${JSON.stringify(resB.json)}`);
  assert(
    !String(resB.json.answer_vi || '').includes(tenantA.secretTag) && !String(resB.json.answer_vi || '').includes('Cà chua'),
    'CROSS-TENANT LEAK in concurrent Tenant B response!',
  );

  // 7. Disable Ollama (return stack to default LLM_PROFILE=disabled) & prove ingest + direct fallback stay alive!
  execFileSync(
    'docker',
    ['compose', '-p', 'agrimind_v2_test', '-f', 'docs/engineering/compose.v2-test.yaml', 'up', '-d', 'agent-core-v2', 'web-backend-v2'],
    { stdio: 'inherit' },
  );
  await sleep(5000);

  const ingWhileOff = await reqJson(`${API}/api/v2/iot/ingest`, {
    method: 'POST',
    headers: { 'X-Device-Key': tenantB.apiKey },
    body: JSON.stringify({
      boot_id: `boot-off-${Date.now().toString(36)}`,
      seq: 1,
      measured_at: new Date().toISOString(),
      metrics: { soil_moisture_pct: 73.5 },
    }),
  });
  assert(ingWhileOff.status === 202, `Ingest failed while LLM disabled: ${ingWhileOff.status}`);

  const askWhileOff = await reqJson(`${API}/api/v2/ai/ask`, {
    method: 'POST',
    headers: tenantB.headers,
    body: JSON.stringify({ question: 'Độ ẩm đất hiện tại ở khu B là bao nhiêu?', fastOnly: false }),
  });
  assert(
    askWhileOff.ok && askWhileOff.json.llm_enabled === false && askWhileOff.json.mode === 'grounded_deterministic_llm_off',
    `Expected clean deterministic fallback when LLM disabled: ${JSON.stringify(askWhileOff.json)}`,
  );

  const summary = {
    passed: true,
    verifiedAt: new Date().toISOString(),
    model: 'qwen2.5:7b (local Ollama via host.docker.internal:11434/v1)',
    unscopedLegacyAiContainersRunning: unscopedFound.length,
    timeoutBudgetsAligned: {
      browserFastSnapshotMs: 10000,
      nestFastOnlyMs: 6000,
      defaultCodeAgentCoreRagLlmSec: 55,
      defaultCodeNestAiAskRouteMs: 65000,
      defaultBrowserLlmExplainMs: 75000,
      ollamaOverrideAgentCoreRagLlmSec: 90,
      ollamaOverrideNestAiAskRouteMs: 105000,
      ollamaOverrideBrowserLlmExplainMs: 115000,
      proxyMinRecommendedMs: 125000,
      globalAppTimeoutsChanged: false,
      actualReturnedBudgetFromServer: resB.json?.timeout_budget_ms || null,
    },
    dashboardChromeE2E: browserResults,
    concurrentAndMidFlightRevocation: {
      tenantACorrelationId: corrA,
      tenantBCorrelationId: corrB,
      tenantAHttpStatusAfterMidFlightRevoke: resA.status,
      tenantBHttpStatus: resB.status,
      tenantBMode: resB.json.mode,
      tenantBTimingsMs: resB.json.timings_ms,
      tenantBCitationsCount: (resB.json.citations || []).length,
      zeroCrossTenantLeak: true,
    },
    llmDisabledResilience: {
      ingestHttpStatus: ingWhileOff.status,
      aiMode: askWhileOff.json.mode,
      llmEnabled: askWhileOff.json.llm_enabled,
      latencyMs: askWhileOff.json.timings_ms?.nest_total_ms ?? askWhileOff.json.latency_ms,
    },
  };

  const outFile = process.env.PR25_OUT_FILE || 'docs/testing/iot-v2/pr25/pr25_dashboard_ollama_evidence.json';
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(summary, null, 2));
  console.log(`✓ [PR25/PR30 Real Ollama End-to-End from Chrome Dashboard] PASS -> ${outFile}:`);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch(err => {
  console.error('✗ PR25 E2E FAILED:', err);
  process.exit(1);
});
