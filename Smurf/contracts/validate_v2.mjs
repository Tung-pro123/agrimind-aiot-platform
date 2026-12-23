/**
 * Shared Telemetry Event v2 validator (Node/TS runtime).
 * Mirrors Smurf/contracts/validate_v2.py and Smurf/contracts/telemetry.v2.schema.json.
 */

export const METRIC_SPECS_V2 = {
  soil_moisture_pct: { min: 0, max: 100, unit: "%", label: "Độ ẩm đất" },
  soil_temperature_c: { min: -40, max: 85, unit: "°C", label: "Nhiệt độ đất" },
  air_temperature_c: { min: -50, max: 80, unit: "°C", label: "Nhiệt độ không khí" },
  air_humidity_pct: { min: 0, max: 100, unit: "%", label: "Độ ẩm không khí" },
  rainfall_mm_h: { min: 0, max: 500, unit: " mm/h", label: "Cường độ mưa" },
  wind_speed_m_s: { min: 0, max: 120, unit: " m/s", label: "Tốc độ gió" },
  flow_rate_l_m: { min: 0, max: 5000, unit: " L/phút", label: "Lưu lượng nước" },
  power_w: { min: 0, max: 100000, unit: " W", label: "Công suất bơm" },
  ph: { min: 0, max: 14, unit: "", label: "Độ pH" },
  tank_level_pct: { min: 0, max: 100, unit: "%", label: "Mực nước bồn" },
  lux: { min: 0, max: 200000, unit: " lux", label: "Độ rọi ánh sáng" },
  pump_on: { min: 0, max: 1, unit: "", label: "Trạng thái bơm", enumValues: [0, 1] },
};

const VALID_SOURCES = new Set(["live", "test", "sim"]);
const VALID_TRANSPORTS = new Set(["https", "mqtt", "web_tester", "simulator"]);
const VALID_QUALITIES = new Set(["valid", "suspect", "conflict"]);
const VALID_DEVICE_TYPES = new Set(["SOIL", "WEATHER", "PUMP", "PH", "TANK", "SUN", "CUSTOM"]);
const ISO_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

const ALLOWED_TOP_KEYS = new Set([
  "schema_version",
  "event_id",
  "tenant_id",
  "farm_id",
  "zone_id",
  "device_id",
  "display_code",
  "device_name",
  "device_type",
  "binding_version",
  "mapping_version",
  "source",
  "transport",
  "boot_id",
  "seq",
  "event_time",
  "received_at",
  "metrics",
  "quality",
  "simulation_id",
]);

function isIsoWithTz(value) {
  return typeof value === "string" && ISO_UTC_REGEX.test(value) && Number.isFinite(Date.parse(value));
}

export function validateTelemetryEventV2(event) {
  const errors = [];
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return { valid: false, errors: ["event must be an object"] };
  }

  for (const key of Object.keys(event)) {
    if (!ALLOWED_TOP_KEYS.has(key)) errors.push(`unexpected field: ${key}`);
  }

  if (event.schema_version !== 2) errors.push("schema_version must be 2");
  for (const field of ["event_id", "tenant_id", "farm_id", "device_id", "boot_id"]) {
    if (typeof event[field] !== "string" || !event[field].trim()) {
      errors.push(`${field} must be a non-empty string`);
    }
  }
  if (event.zone_id !== null && (typeof event.zone_id !== "string" || !event.zone_id.trim())) {
    errors.push("zone_id must be a non-empty string or null");
  }
  if (event.device_type !== undefined && !VALID_DEVICE_TYPES.has(event.device_type)) {
    errors.push("device_type is invalid");
  }
  if (!Number.isInteger(event.binding_version) || event.binding_version < 1) {
    errors.push("binding_version must be an integer >= 1");
  }
  if (!Number.isInteger(event.mapping_version) || event.mapping_version < 1) {
    errors.push("mapping_version must be an integer >= 1");
  }
  if (!VALID_SOURCES.has(event.source)) errors.push("source must be live, test, or sim");
  if (!VALID_TRANSPORTS.has(event.transport)) errors.push("transport is invalid");
  if (!Number.isInteger(event.seq) || event.seq < 0) errors.push("seq must be an integer >= 0");
  if (!isIsoWithTz(event.event_time)) errors.push("event_time must be ISO-8601 with timezone");
  if (!isIsoWithTz(event.received_at)) errors.push("received_at must be ISO-8601 with timezone");
  if (!VALID_QUALITIES.has(event.quality)) errors.push("quality must be valid, suspect, or conflict");

  if (!event.metrics || typeof event.metrics !== "object" || Array.isArray(event.metrics)) {
    errors.push("metrics must be a non-empty object");
  } else {
    const entries = Object.entries(event.metrics);
    if (entries.length === 0) {
      errors.push("metrics must contain at least one measurement");
    }
    for (const [k, v] of entries) {
      const spec = METRIC_SPECS_V2[k];
      if (!spec) {
        errors.push(`metrics.${k} is not in canonical catalog`);
        continue;
      }
      if (typeof v !== "number" || !Number.isFinite(v)) {
        errors.push(`metrics.${k} must be a finite number`);
        continue;
      }
      if (spec.enumValues && !spec.enumValues.includes(v)) {
        errors.push(`metrics.${k} must be one of ${spec.enumValues.join(",")}`);
        continue;
      }
      if (v < spec.min || v > spec.max) {
        errors.push(`metrics.${k} out of range [${spec.min}, ${spec.max}]`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}
