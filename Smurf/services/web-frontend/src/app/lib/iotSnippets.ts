import type { IotDeviceRecord, IotOverviewResponse } from "./types";

const CANONICAL_SAMPLE_VALUES: Record<string, number | string> = {
  soil_moisture: 39.4,
  temperature: 28.6,
  humidity: 68.5,
  rainfall: 0.0,
  wind_speed: 2.3,
  flow_rate: 42.5,
  power: 760,
  ph: 6.4,
  level: 78.0,
  lux: 52400,
  status: "ON",
};

export function buildSampleRawPayload(
  device: IotDeviceRecord,
  presets?: IotOverviewResponse["presets"],
): Record<string, number | string> {
  const entries = Object.entries(device.fieldMapping || {});
  if (entries.length > 0) {
    const sample: Record<string, number | string> = {};
    for (const [sourceKey, targetKey] of entries) {
      sample[sourceKey] = CANONICAL_SAMPLE_VALUES[targetKey] ?? 42.0;
    }
    return sample;
  }
  return presets?.[device.deviceType]?.sampleRaw ?? { soil_moisture: 41.2, temperature: 28.4 };
}

export type SnippetLang = "esp32" | "python" | "curl" | "mqtt";

export function generateIntegrationSnippet(
  lang: SnippetLang,
  device: IotDeviceRecord,
  options: {
    apiBaseUrl: string;
    mqttInfo?: IotOverviewResponse["mqttInfo"];
    revealedApiKey?: string | null;
    samplePayload: Record<string, number | string>;
  },
): string {
  const webhookUrl = `${options.apiBaseUrl.replace(/\/$/, "")}/api/v1/iot/ingest`;
  const keyPlaceholder = options.revealedApiKey || "<DAN_DEVICE_API_KEY_CUA_BAN>";
  const jsonCompact = JSON.stringify(options.samplePayload);
  const jsonPretty = JSON.stringify(options.samplePayload, null, 2);

  if (lang === "curl") {
    return `curl -X POST "${webhookUrl}" \\
  -H "Content-Type: application/json" \\
  -H "X-Device-Key: ${keyPlaceholder}" \\
  -d '${jsonCompact}'`;
  }

  if (lang === "python") {
    return `import time
import requests

API_URL = "${webhookUrl}"
DEVICE_KEY = "${keyPlaceholder}"

# Dữ liệu thô từ cảm biến của bạn — AgriMind tự ánh xạ theo cấu hình thiết bị ${device.deviceCode}
payload = ${jsonPretty.replace(/"ON"/g, '"ON"')}

response = requests.post(
    API_URL,
    headers={
        "Content-Type": "application/json",
        "X-Device-Key": DEVICE_KEY,
    },
    json=payload,
    timeout=10,
)
print("HTTP", response.status_code, response.json())`;
  }

  if (lang === "mqtt") {
    const broker = options.mqttInfo?.brokerHost || "localhost";
    const port = options.mqttInfo?.brokerPort || 1883;
    const topic = options.mqttInfo?.topic || "hackathon/smurf/test/telemetry";
    const mqttPayload = JSON.stringify(
      {
        device_code: device.deviceCode,
        zone: device.zone,
        ...options.samplePayload,
      },
      null,
      2,
    );
    return `# Kết nối trực tiếp qua MQTT Broker (Mosquitto / Gateway LoRaWAN)
# Broker: ${broker}:${port}
# Topic : ${topic}

mosquitto_pub -h ${broker} -p ${port} \\
  -t "${topic}" \\
  -m '${JSON.stringify({ device_code: device.deviceCode, zone: device.zone, ...options.samplePayload })}'

# Payload JSON chuẩn gửi lên MQTT:
${mqttPayload}`;
  }

  // Default: ESP32 Arduino C++
  const escapedJson = jsonCompact.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `#include <WiFi.h>
#include <HTTPClient.h>

const char* WIFI_SSID   = "TEN_WIFI_NONG_TRAI";
const char* WIFI_PASS   = "MAT_KHAU_WIFI";
const char* AGRIMIND_URL = "${webhookUrl}";
const char* DEVICE_KEY   = "${keyPlaceholder}";

void setup() {
  Serial.begin(115200);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.println("\\nĐã kết nối WiFi!");
}

void loop() {
  if (WiFi.status() == WL_CONNECTED) {
    HTTPClient http;
    http.begin(AGRIMIND_URL);
    http.addHeader("Content-Type", "application/json");
    http.addHeader("X-Device-Key", DEVICE_KEY);

    // Thay bằng giá trị đọc thực tế từ cảm biến của ${device.deviceCode}
    String payload = "${escapedJson}";
    int statusCode = http.POST(payload);
    Serial.printf("[AgriMind] HTTP %d: %s\\n", statusCode, http.getString().c_str());
    http.end();
  }
  delay(10000); // Gửi mỗi 10 giây
}`;
}
