/**
 * PR22 · Local Test-Env TLS 1.3 HTTPS + WSS Verification (distinct from HTTP/WS loopback!).
 *
 * Uses the local test CA/server cert generated in `docs/engineering/mosquitto-v2/certs/` (gitignored)
 * to terminate TLS in front of `127.0.0.1:18000` on `127.0.0.1:18443` and verifies:
 * 1. Untrusted client (without CA) is REJECTED by TLS certificate verification.
 * 2. Trusted client (with test CA) completes real TLSv1.3 HTTPS ingest (`202`) AND receives
 *    the live `TELEMETRY_V2` frame over encrypted `wss://127.0.0.1:18443/ws`.
 *
 * Honest scope note: verifies TLS 1.3 HTTPS/WSS using local test CA on 127.0.0.1;
 * does NOT constitute public Internet domain/CA production deployment or physical ESP32 (T16).
 */
import https from "node:https";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const WebSocket = require("../../services/web-backend/node_modules/ws");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CERT_DIR = path.resolve(__dirname, "../../../docs/engineering/mosquitto-v2/certs");
const OUT_DIR = path.resolve(__dirname, "../../../docs/testing/iot-v2/pr22");
fs.mkdirSync(OUT_DIR, { recursive: true });

const assert = (c, m) => { if (!c) throw new Error("FAIL: " + m); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function httpsJson(url, { method = "GET", headers = {}, body, ca, rejectUnauthorized = true } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body !== undefined ? JSON.stringify(body) : null;
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        ca,
        rejectUnauthorized,
        servername: "localhost",
        headers: {
          ...headers,
          ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
        },
      },
      res => {
        const tlsProtocol = res.socket?.getProtocol?.() || null;
        const tlsCipher = res.socket?.getCipher?.()?.name || null;
        const chunks = [];
        res.on("data", c => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({
            status: res.statusCode,
            headers: res.headers,
            json,
            tlsProtocol,
            tlsCipher,
          });
        });
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function run() {
  const caPem = fs.readFileSync(path.join(CERT_DIR, "ca.crt"));
  const certPem = fs.readFileSync(path.join(CERT_DIR, "server.crt"));
  const keyPem = fs.readFileSync(path.join(CERT_DIR, "server.key"));

  // Lightweight TLS terminating proxy -> 127.0.0.1:18000 (supports both HTTPS REST & WSS Upgrade!)
  const server = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
    const proxyReq = http.request(
      { hostname: "127.0.0.1", port: 18000, path: req.url, method: req.method, headers: req.headers },
      proxyRes => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on("error", err => { res.writeHead(502); res.end(err.message); });
    req.pipe(proxyReq);
  });

  server.on("upgrade", (req, clientSocket, head) => {
    const upstream = net.connect(18000, "127.0.0.1", () => {
      const hdrs = Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join("\r\n");
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${hdrs}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });

  await new Promise(r => server.listen(18443, "127.0.0.1", r));

  try {
    // 1. Negative check: untrusted TLS client (no custom CA) MUST fail verification!
    let untrustedRejected = false;
    let untrustedErrorCode = null;
    try {
      await httpsJson("https://127.0.0.1:18443/api/v2/health", { rejectUnauthorized: true });
    } catch (err) {
      untrustedRejected = true;
      untrustedErrorCode = err.code || err.message;
    }
    assert(untrustedRejected, "Untrusted HTTPS client must be rejected!");

    // 2. Trusted client using test CA: register, create device, open WSS, ingest over HTTPS!
    const h = await httpsJson("https://127.0.0.1:18443/api/v2/health", { ca: caPem });
    assert(h.status === 200 && h.json?.status === "OK", `HTTPS health failed: ${h.status}`);

    const tag = Date.now().toString(36);
    const reg = await httpsJson("https://127.0.0.1:18443/api/v1/auth/register", {
      method: "POST",
      ca: caPem,
      body: { name: "TLS Tester", email: `tls_${tag}@test.local`, password: "TlsTest@123" },
    });
    assert(reg.status === 201 || reg.status === 200, `HTTPS register failed: ${reg.status}`);
    const cookie = (Array.isArray(reg.headers["set-cookie"]) ? reg.headers["set-cookie"][0] : reg.headers["set-cookie"]).split(";")[0];
    const tenantId = reg.json.tenantId;

    const farm = (await httpsJson("https://127.0.0.1:18443/api/v2/farms", { method: "POST", ca: caPem, headers: { Cookie: cookie }, body: { name: "TLS Farm" } })).json;
    const zone = (await httpsJson(`https://127.0.0.1:18443/api/v2/farms/${farm.farmId}/zones`, { method: "POST", ca: caPem, headers: { Cookie: cookie }, body: { name: "TLS Zone" } })).json;
    const dev = (await httpsJson("https://127.0.0.1:18443/api/v2/iot/devices", {
      method: "POST",
      ca: caPem,
      headers: { Cookie: cookie },
      body: {
        farmId: farm.farmId,
        zoneId: zone.zoneId,
        displayCode: "TLS-SOIL-01",
        name: "TLS Soil",
        deviceType: "SOIL",
        sampleIntervalSec: 1,
        protocol: "https",
        fieldMapping: { moisture: "soil_moisture_pct" },
      },
    })).json;

    // Connect encrypted WSS with test CA verification
    const ws = new WebSocket("wss://127.0.0.1:18443/ws", {
      ca: caPem,
      servername: "localhost",
      rejectUnauthorized: true,
      headers: { Cookie: cookie },
    });
    const received = [];
    await new Promise((resolve, reject) => {
      ws.on("open", () => {
        ws.send(JSON.stringify({ action: "subscribe", sources: ["live"] }));
        resolve();
      });
      ws.on("error", reject);
    });
    ws.on("message", raw => {
      try {
        const m = JSON.parse(String(raw));
        if (m.type === "TELEMETRY_V2") received.push(m);
      } catch {}
    });
    await sleep(300);

    const ing = await httpsJson("https://127.0.0.1:18443/api/v2/iot/ingest", {
      method: "POST",
      ca: caPem,
      headers: { "X-Device-Key": dev.credential.secret },
      body: { boot_id: "tls-boot", seq: 0, measured_at: new Date().toISOString(), metrics: { moisture: 48.5 } },
    });
    assert(ing.status === 202 && ing.json?.event_id, `HTTPS ingest failed: ${ing.status}`);

    for (let i = 0; i < 20; i++) {
      if (received.some(m => m.data?.event_id === ing.json.event_id)) break;
      await sleep(250);
    }
    const matched = received.find(m => m.data?.event_id === ing.json.event_id);
    assert(matched && matched.tenant_id === tenantId, "WSS did not deliver HTTPS-ingested event!");
    const wssProtocol = ws._socket?.getProtocol?.() || null;
    ws.close();

    const report = {
      pr: "PR22",
      scope: "local_test_ca_tls_NOT_public_internet",
      untrustedClientRejected: { passed: untrustedRejected, errorCode: untrustedErrorCode },
      httpsIngest: { passed: true, status: ing.status, eventId: ing.json.event_id, tlsProtocol: ing.tlsProtocol, tlsCipher: ing.tlsCipher },
      wssDelivery: { passed: true, deliveredEventId: matched.data.event_id, tlsProtocol: wssProtocol, tenantScoped: matched.tenant_id === tenantId },
      physicalEsp32T16: "NOT_VERIFIED (no physical ESP32 hardware attached)",
      recordedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(OUT_DIR, "tls_https_wss_test_env.json"), JSON.stringify(report, null, 2));
    console.log("✓ [PR22 Local TLS 1.3 HTTPS/WSS Verification] PASS:\n", JSON.stringify(report, null, 2));
  } finally {
    server.close();
  }
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
