import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateTelemetryEventV2 } from "../../contracts/validate_v2.mjs";
import { generateOneHzSeries } from "./generator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(__dirname, "../../contracts/fixtures/telemetry_v2_fixtures.json");
const fixtures = JSON.parse(fs.readFileSync(fixturePath, "utf8"));

let passed = 0;
for (const item of fixtures.valid) {
  const res = validateTelemetryEventV2(item.event);
  if (!res.valid) {
    console.error(`FAIL valid fixture ${item.case}:`, res.errors);
    process.exit(1);
  }
  passed++;
}

for (const item of fixtures.invalid) {
  const res = validateTelemetryEventV2(item.event);
  if (res.valid) {
    console.error(`FAIL invalid fixture ${item.case}: unexpectedly passed`);
    process.exit(1);
  }
  if (!res.errors.some(err => err.includes(item.expected_reason))) {
    console.error(`FAIL invalid fixture ${item.case}: expected '${item.expected_reason}' in`, res.errors);
    process.exit(1);
  }
  passed++;
}

// Deterministic generator check
const s1 = generateOneHzSeries({ count: 60, seed: 42, baseMetrics: { moisture: 30.0, soilTemp: 24.5 } });
const s2 = generateOneHzSeries({ count: 60, seed: 42, baseMetrics: { moisture: 30.0, soilTemp: 24.5 } });
if (JSON.stringify(s1) !== JSON.stringify(s2) || s1.length !== 60 || s1[59].seq !== 59) {
  console.error("FAIL deterministic generator mismatch");
  process.exit(1);
}
passed++;

console.log(`T00-TS-CONTRACT PASS (${passed}/${passed} checks)`);
