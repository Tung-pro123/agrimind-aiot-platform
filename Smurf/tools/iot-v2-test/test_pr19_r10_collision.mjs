/**
 * PR19 · R10 Integration Test — Event ID Uniqueness & 1:1 Receipt-to-Outbox Guarantee.
 *
 * Reproduces R10 BEFORE PR19 fix and verifies AFTER PR19 fix on live stack (agrimind_v2_test):
 * 1a. Same device, same (boot01, seq=1): source=test first, then source=live -> must produce 2 distinct event_ids, 2 receipts, 2 telemetry_raw, 2 outbox rows.
 * 1b. Reverse order (source=live first, then source=test with boot02, seq=1) -> 2 distinct event_ids, 2 receipts, 2 telemetry_raw, 2 outbox rows.
 * 2.  Two distinct devices sharing identical 8-char UUID prefix, both sending (boot-prefix, seq=1) -> 2 distinct event_ids, 2 receipts, 2 telemetry_raw, 2 outbox rows.
 * 3.  Two concurrent identical HTTPS requests for same (device, boot-conc, seq=1) -> 1 ACCEPTED (202) + 1 DUPLICATE (200) with IDENTICAL event_id, 1 receipt, 1 raw, 1 outbox.
 * 4.  Cross-transport replay (HTTPS then internal MQTT ingest for same source=live, boot, seq) -> DUPLICATE (200) with SAME event_id, 0 new rows; conflicting value -> 409 Conflict.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";

const API = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";
const INTERNAL_TOKEN = process.env.INTERNAL_SERVICE_TOKEN || "agrimind_v2_internal_test_token";

const assert = (c, m) => { if (!c) throw new Error("FAIL: " + m); };

async function api(p, { method = "GET", cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const r = await fetch(`${API}${p}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, headers: r.headers, json: await r.json().catch(() => null) };
}

function pgQueryJson(sql) {
  const out = execFileSync(
    "docker",
    ["exec", PG_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c", sql],
    { encoding: "utf8" },
  ).trim();
  return JSON.parse(out);
}

function pgExec(sql) {
  execFileSync(
    "docker",
    ["exec", "-i", PG_CONTAINER, "psql", "-v", "ON_ERROR_STOP=1", "-U", "agrimind_migrator", "-d", "agrimind_v2"],
    { input: sql, encoding: "utf8" },
  );
}

function countRows(tenantId, deviceIds, bootId, seq) {
  const idList = deviceIds.map(id => `'${id}'::uuid`).join(",");
  const sql = `
    SELECT json_build_object(
      'receipts', (SELECT COUNT(*) FROM ingest_receipts WHERE tenant_id='${tenantId}' AND device_id IN (${idList}) AND boot_id='${bootId}' AND seq=${seq}),
      'raw',      (SELECT COUNT(*) FROM telemetry_raw   WHERE tenant_id='${tenantId}' AND device_id IN (${idList}) AND boot_id='${bootId}' AND seq=${seq}),
      'outbox',   (SELECT COUNT(*) FROM outbox          WHERE tenant_id='${tenantId}' AND payload_json->>'device_id' IN (${deviceIds.map(i => `'${i}'`).join(",")}) AND payload_json->>'boot_id'='${bootId}' AND (payload_json->>'seq')::int=${seq})
    )::text;
  `;
  return pgQueryJson(sql);
}

async function run() {
  const tag = Date.now().toString(36);
  const email = `pr19_${tag}@test.local`;
  const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: "PR19 Tester", email, password: "Pr19Test@123" } });
  assert(reg.status === 201 || reg.status === 200, `Register failed: ${reg.status}`);
  const cookie = reg.headers.get("set-cookie").split(";")[0];
  const tenantId = reg.json.tenantId;

  const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: "PR19 Farm" } })).json;
  const zone = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: "PR19 Zone" } })).json;
  const devRes = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie,
    body: {
      farmId: farm.farmId,
      zoneId: zone.zoneId,
      displayCode: "PR19-DEV-1",
      name: "PR19 Device 1",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct" },
    },
  })).json;
  const devId = devRes.device.deviceId;
  const devKey = devRes.credential.secret;

  // --- CASE 1a: test THEN live with exact same (device_id, boot01, seq=1) ---
  const ts1 = new Date().toISOString();
  const rTest1 = await api(`/api/v2/iot/devices/${devId}/test`, {
    method: "POST",
    cookie,
    body: { boot_id: "boot01", seq: 1, measured_at: ts1, metrics: { moisture: 25.0 } },
  });
  assert(rTest1.status === 202, `Case 1a test failed: ${rTest1.status} ${JSON.stringify(rTest1.json)}`);

  // Verify live device still WAITING_FIRST_SAMPLE after web test!
  const devAfterTest = (await api(`/api/v2/iot/devices/${devId}`, { cookie })).json;
  assert(devAfterTest.connectivity === "WAITING_FIRST_SAMPLE", `Web test polluted live connectivity: ${devAfterTest.connectivity}`);

  const rLive1 = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": devKey },
    body: { boot_id: "boot01", seq: 1, measured_at: ts1, metrics: { moisture: 35.0 } },
  });
  assert(rLive1.status === 202, `Case 1a live failed (R10 collision!): status=${rLive1.status} body=${JSON.stringify(rLive1.json)}`);
  assert(rTest1.json.event_id !== rLive1.json.event_id, `Case 1a event_id collision: both=${rTest1.json.event_id}`);
  const c1a = countRows(tenantId, [devId], "boot01", 1);
  assert(c1a.receipts === 2 && c1a.raw === 2 && c1a.outbox === 2, `Case 1a PG mismatch: ${JSON.stringify(c1a)}`);
  console.log("✓ [Case 1a] test -> live same (boot01, seq=1):", c1a, "event_ids:", rTest1.json.event_id, rLive1.json.event_id);

  // --- CASE 1b: live THEN test with exact same (device_id, boot02, seq=1) ---
  const ts2 = new Date().toISOString();
  const rLive2 = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": devKey },
    body: { boot_id: "boot02", seq: 1, measured_at: ts2, metrics: { moisture: 40.0 } },
  });
  assert(rLive2.status === 202, `Case 1b live failed: ${rLive2.status}`);
  const rTest2 = await api(`/api/v2/iot/devices/${devId}/test`, {
    method: "POST",
    cookie,
    body: { boot_id: "boot02", seq: 1, measured_at: ts2, metrics: { moisture: 15.0 } },
  });
  assert(rTest2.status === 202, `Case 1b test failed (R10 collision!): status=${rTest2.status} body=${JSON.stringify(rTest2.json)}`);
  assert(rLive2.json.event_id !== rTest2.json.event_id, `Case 1b event_id collision: both=${rLive2.json.event_id}`);
  const c1b = countRows(tenantId, [devId], "boot02", 1);
  assert(c1b.receipts === 2 && c1b.raw === 2 && c1b.outbox === 2, `Case 1b PG mismatch: ${JSON.stringify(c1b)}`);
  console.log("✓ [Case 1b] live -> test same (boot02, seq=1):", c1b);

  // --- CASE 2: Two distinct devices sharing identical 8-char UUID prefix ---
  const prefix = crypto.randomBytes(4).toString("hex");
  const uuid1 = `${prefix}-1111-4111-8111-000000000001`;
  const uuid2 = `${prefix}-2222-4222-8222-000000000002`;
  const rawKey1 = `agm_pr19_${prefix}_k1`;
  const rawKey2 = `agm_pr19_${prefix}_k2`;
  const hash1 = crypto.createHash("sha256").update(rawKey1).digest("hex");
  const hash2 = crypto.createHash("sha256").update(rawKey2).digest("hex");
  pgExec(`
    INSERT INTO devices (device_id, tenant_id, farm_id, zone_id, display_code, name, device_type, protocol, sample_interval_sec, status)
    VALUES
      ('${uuid1}', '${tenantId}', '${farm.farmId}', '${zone.zoneId}', 'PFX-1', 'Prefix 1', 'SOIL', 'https', 1, 'ACTIVE'),
      ('${uuid2}', '${tenantId}', '${farm.farmId}', '${zone.zoneId}', 'PFX-2', 'Prefix 2', 'SOIL', 'https', 1, 'ACTIVE');
    INSERT INTO device_bindings (tenant_id, device_id, farm_id, zone_id, version, effective_from)
    VALUES
      ('${tenantId}', '${uuid1}', '${farm.farmId}', '${zone.zoneId}', 1, now() - interval '1 hour'),
      ('${tenantId}', '${uuid2}', '${farm.farmId}', '${zone.zoneId}', 1, now() - interval '1 hour');
    INSERT INTO metric_mappings (tenant_id, device_id, version, mapping_json)
    VALUES
      ('${tenantId}', '${uuid1}', 1, '{"moisture":"soil_moisture_pct"}'::jsonb),
      ('${tenantId}', '${uuid2}', 1, '{"moisture":"soil_moisture_pct"}'::jsonb);
    INSERT INTO device_credentials (tenant_id, device_id, transport, key_prefix, key_hash, status)
    VALUES
      ('${tenantId}', '${uuid1}', 'https', '${rawKey1.slice(0, 12)}', '${hash1}', 'ACTIVE'),
      ('${tenantId}', '${uuid2}', 'https', '${rawKey2.slice(0, 12)}', '${hash2}', 'ACTIVE');
  `);

  const ts3 = new Date().toISOString();
  const rp1 = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": rawKey1 },
    body: { boot_id: "boot-pfx", seq: 1, measured_at: ts3, metrics: { moisture: 31.0 } },
  });
  const rp2 = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": rawKey2 },
    body: { boot_id: "boot-pfx", seq: 1, measured_at: ts3, metrics: { moisture: 62.0 } },
  });
  assert(rp1.status === 202 && rp2.status === 202, `Case 2 shared-prefix failed (R10!): p1=${rp1.status} p2=${rp2.status} ${JSON.stringify(rp2.json)}`);
  assert(rp1.json.event_id !== rp2.json.event_id, `Case 2 event_id collision on shared 8-char prefix: ${rp1.json.event_id}`);
  const c2 = countRows(tenantId, [uuid1, uuid2], "boot-pfx", 1);
  assert(c2.receipts === 2 && c2.raw === 2 && c2.outbox === 2, `Case 2 PG mismatch: ${JSON.stringify(c2)}`);
  console.log("✓ [Case 2] Same 8-char UUID prefix devices:", c2);

  // --- CASE 3: Two concurrent identical requests for same sample ---
  const ts4 = new Date().toISOString();
  const payload4 = { boot_id: "boot-conc", seq: 1, measured_at: ts4, metrics: { moisture: 44.0 } };
  const [rc1, rc2] = await Promise.all([
    api("/api/v2/iot/ingest", { method: "POST", headers: { "X-Device-Key": devKey }, body: payload4 }),
    api("/api/v2/iot/ingest", { method: "POST", headers: { "X-Device-Key": devKey }, body: payload4 }),
  ]);
  const statuses = [rc1.status, rc2.status].sort();
  assert(statuses[0] === 200 && statuses[1] === 202, `Case 3 concurrent expected [200, 202], got ${JSON.stringify(statuses)}`);
  assert(rc1.json.event_id === rc2.json.event_id && rc1.json.receipt_id === rc2.json.receipt_id,
    `Case 3 concurrent returned different IDs: ${JSON.stringify(rc1.json)} vs ${JSON.stringify(rc2.json)}`);
  const c3 = countRows(tenantId, [devId], "boot-conc", 1);
  assert(c3.receipts === 1 && c3.raw === 1 && c3.outbox === 1, `Case 3 PG mismatch: ${JSON.stringify(c3)}`);
  console.log("✓ [Case 3] Concurrent identical requests deduplicated cleanly:", c3, "event_id:", rc1.json.event_id);

  // --- CASE 4: Same sample replayed across HTTPS -> MQTT (same source=live) + 409 Conflict ---
  const mqttCredRes = await api(`/api/v2/iot/devices/${devId}/credentials`, {
    method: "POST",
    cookie,
    body: { transport: "mqtt" },
  });
  assert(mqttCredRes.status === 201 || mqttCredRes.status === 200, `Issue MQTT cred failed: ${mqttCredRes.status}`);

  const rMqttDup = await api("/api/v2/internal/mqtt-ingest", {
    method: "POST",
    headers: { "X-Internal-Service-Token": INTERNAL_TOKEN },
    body: { device_uuid: devId, payload: payload4 },
  });
  assert(rMqttDup.status === 200 && rMqttDup.json.duplicate === true && rMqttDup.json.event_id === rc1.json.event_id,
    `Case 4 HTTPS->MQTT replay mismatch: ${rMqttDup.status} ${JSON.stringify(rMqttDup.json)}`);
  const rConflict = await api("/api/v2/internal/mqtt-ingest", {
    method: "POST",
    headers: { "X-Internal-Service-Token": INTERNAL_TOKEN },
    body: { device_uuid: devId, payload: { ...payload4, metrics: { moisture: 99.0 } } },
  });
  assert(rConflict.status === 409, `Case 4 conflict expected 409, got ${rConflict.status}`);
  const c4 = countRows(tenantId, [devId], "boot-conc", 1);
  assert(c4.receipts === 1 && c4.raw === 1 && c4.outbox === 1, `Case 4 PG count grew on replay/conflict: ${JSON.stringify(c4)}`);
  console.log("✓ [Case 4] Cross-transport HTTPS->MQTT dedup (200) & conflict (409):", c4);

  console.log("\nALL PR19 (R10) INTEGRATION CHECKS PASSED!");
}

run().catch(e => {
  console.error(e.message || e);
  process.exit(1);
});
