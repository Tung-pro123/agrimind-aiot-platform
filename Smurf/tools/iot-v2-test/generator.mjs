/**
 * Deterministic seeded telemetry data generator for AgriMind v2 tests (T00–T18).
 * Produces reproducible 1 Hz samples for User A (30%), User B (70%), and WX-B storm scenarios.
 */

export function mulberry32(seed) {
  let t = seed >>> 0;
  return function next() {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateOneHzSeries({
  bootId = "boot-01",
  startIso = "2026-12-23T08:00:00.000Z",
  count = 60,
  intervalMs = 1000,
  seed = 20261223,
  baseMetrics = { moisture: 30.0, soilTemp: 24.5 },
  jitter = 0.0,
} = {}) {
  const rand = mulberry32(seed);
  const startMs = Date.parse(startIso);
  const out = [];
  for (let seq = 0; seq < count; seq++) {
    const metrics = {};
    for (const [k, v] of Object.entries(baseMetrics)) {
      const delta = jitter > 0 ? (rand() * 2 - 1) * jitter : 0;
      metrics[k] = Number((v + delta).toFixed(2));
    }
    out.push({
      boot_id: bootId,
      seq,
      measured_at: new Date(startMs + seq * intervalMs).toISOString(),
      metrics,
    });
  }
  return out;
}
