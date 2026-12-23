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

export function generateV2OneHzSnippet(
  lang: SnippetLang,
  opts: {
    deviceId: string;
    displayCode: string;
    sampleIntervalSec: number;
    apiBaseUrl: string;
    mqttBrokerHost: string;
    mqttBrokerPort: number;
    mqttUsername?: string | null;
    sampleMetrics: Record<string, number>;
  },
): string {
  const intervalSec = Math.max(1, Number(opts.sampleIntervalSec || 1));
  const intervalMs = intervalSec * 1000;
  const ingestUrl = `${opts.apiBaseUrl.replace(/\/$/, "")}/api/v2/iot/ingest`;
  const metricsJson = JSON.stringify(opts.sampleMetrics);

  if (lang === "curl") {
    return `# Không lưu bí mật trong kho mã — dán khóa vào biến môi trường trước khi chạy
export AGRIMIND_DEVICE_KEY="<DAN_KHOA_BI_MAT_1_LAN>"
BOOT_ID="curl-$(date -u +%s)-$$"
SEQ=0
MEASURED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

# Gửi 1 mẫu với thời gian UTC hiện tại và boot_id/seq mới (tăng SEQ mỗi lần gửi mẫu khác)
curl -i -X POST "${ingestUrl}" \\
  -H "Content-Type: application/json" \\
  -H "X-Device-Key: $AGRIMIND_DEVICE_KEY" \\
  -d "{\\"boot_id\\":\\"$BOOT_ID\\",\\"seq\\":$SEQ,\\"measured_at\\":\\"$MEASURED_AT\\",\\"metrics\\":${metricsJson.replace(/"/g, '\\"')}}"`;
  }

  if (lang === "python") {
    return `"""AgriMind v2 · Bộ gửi 1 Hz theo đồng hồ đơn điệu (HTTPS, hàng đợi gửi bù có giới hạn).

Nguyên tắc:
- Giữ nguyên (boot_id, seq, measured_at, metrics) khi gửi lại.
- Tách lỗi tạm thời (429/5xx/mất mạng -> giữ và giãn cách) khỏi lỗi vĩnh viễn (400/401/403/422 -> ghi log, không lặp vô hạn).
- HTTP 409 báo xung đột (SEQ_CONFLICT), TUYỆT ĐỐI không đếm như đã lưu thành công.
- Khi hàng đợi đầy (MAX_PENDING=300), loại mẫu cũ nhất và tăng dropped_gap_count để báo khoảng trống.
"""
import os, time, uuid
from collections import deque
from datetime import datetime, timezone
import requests

INGEST_URL = "${ingestUrl}"
DEVICE_KEY = os.environ["AGRIMIND_DEVICE_KEY"]  # Đặt qua biến môi trường, không lưu cứng
INTERVAL_SEC = ${intervalSec}
MAX_PENDING = 300
MAX_CATCHUP_PER_TICK = 2
BOOT_ID = f"boot-{uuid.uuid4().hex[:8]}"

session = requests.Session()
pending = deque()
stats = {
    "saved": 0,
    "conflicts": 0,
    "permanent_errors": 0,
    "dropped_gap_count": 0,
    "auth_revoked": False,
}
seq = 0
backoff_until = 0.0
backoff_sec = 1.0
next_tick = time.monotonic()

while True:
    now_mono = time.monotonic()
    sample = {
        "boot_id": BOOT_ID,
        "seq": seq,
        "measured_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "metrics": ${metricsJson},
    }
    seq += 1

    if len(pending) >= MAX_PENDING:
        dropped = pending.popleft()
        stats["dropped_gap_count"] += 1
        print(f"[GAP] Hàng đợi đầy ({MAX_PENDING}), bỏ mẫu cũ seq={dropped['seq']} (tổng mất={stats['dropped_gap_count']})")
    pending.append(sample)

    if not stats["auth_revoked"] and now_mono >= backoff_until:
        for _ in range(min(MAX_CATCHUP_PER_TICK, len(pending))):
            item = pending[0]
            try:
                r = session.post(
                    INGEST_URL,
                    headers={"Content-Type": "application/json", "X-Device-Key": DEVICE_KEY},
                    json=item,
                    timeout=3,
                )
                if r.status_code in (200, 202):
                    pending.popleft()
                    stats["saved"] += 1
                    backoff_sec = 1.0
                elif r.status_code == 409:
                    pending.popleft()
                    stats["conflicts"] += 1
                    print(f"[CONFLICT 409] Xung đột boot_id={item['boot_id']} seq={item['seq']}: {r.text}")
                elif r.status_code in (400, 401, 403, 422):
                    pending.popleft()
                    stats["permanent_errors"] += 1
                    print(f"[PERMANENT {r.status_code}] Bỏ mẫu seq={item['seq']}: {r.text}")
                    if r.status_code in (401, 403):
                        stats["auth_revoked"] = True
                        print("[AUTH] Khóa thiết bị bị từ chối/thu hồi — cần cấp khóa mới.")
                        break
                elif r.status_code == 429 or r.status_code >= 500:
                    retry_after = float(r.headers.get("Retry-After", backoff_sec))
                    backoff_until = time.monotonic() + min(30.0, max(1.0, retry_after))
                    backoff_sec = min(30.0, backoff_sec * 2.0)
                    break
                else:
                    backoff_until = time.monotonic() + backoff_sec
                    backoff_sec = min(30.0, backoff_sec * 2.0)
                    break
            except requests.RequestException:
                backoff_until = time.monotonic() + backoff_sec
                backoff_sec = min(30.0, backoff_sec * 2.0)
                break

    next_tick += INTERVAL_SEC
    time.sleep(max(0.0, next_tick - time.monotonic()))`;
  }

  if (lang === "mqtt") {
    return `"""AgriMind v2 · MQTT qua TLS (${opts.mqttBrokerHost}:${opts.mqttBrokerPort}) có hàng đợi chờ /ack và gửi bù.

Nguyên tắc:
- Chờ đăng ký kênh /ack thành công trước khi phát mẫu.
- Đồng bộ callback on_message với vòng lấy mẫu bằng threading.Lock().
- Lưu mẫu chờ theo (boot_id, seq) trong OrderedDict giới hạn MAX_PENDING=300; quá giới hạn báo khoảng trống dropped_gap_count.
- Chỉ xóa khỏi pending khi nhận ACK ứng dụng ACCEPTED hoặc DUPLICATE_IGNORED cho đúng (boot_id, seq).
- Gửi bù khi quá ACK_TIMEOUT_SEC với giãn cách lũy thừa (backoff) và giữ nguyên measured_at/metrics; luôn ưu tiên nhịp đo mới 1 Hz.
- Tách xung đột 409 và lỗi cấu hình/schema vĩnh viễn (400/401/403/422) khỏi lỗi tạm thời (429/5xx/mất mạng).
"""
import json, os, ssl, threading, time, uuid
from collections import OrderedDict
from datetime import datetime, timezone
import paho.mqtt.client as mqtt

DEVICE_UUID = "${opts.deviceId}"
MQTT_USER = "${opts.mqttUsername || "<MQTT_USERNAME_DUOC_CAP>"}"
MQTT_PASS = os.environ["AGRIMIND_MQTT_SECRET"]  # Không ghi cứng vào file
TELEMETRY_TOPIC = f"agrimind/v2/devices/{DEVICE_UUID}/telemetry"
ACK_TOPIC = f"agrimind/v2/devices/{DEVICE_UUID}/ack"

INTERVAL_SEC = ${intervalSec}
ACK_TIMEOUT_SEC = 5.0
MAX_BACKOFF_SEC = 30.0
MAX_PENDING = 300
MAX_RETRY_PER_TICK = 2

state_lock = threading.Lock()
pending = OrderedDict()  # (boot_id, seq) -> {sample, raw, attempts, next_retry_at}
subscribed = False
connected = False
auth_revoked = False
stats = {
    "saved": 0,
    "conflicts": 0,
    "permanent_errors": 0,
    "dropped_gap_count": 0,
    "retries": 0,
}

client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"dev-{DEVICE_UUID[:12]}")
client.username_pw_set(MQTT_USER, MQTT_PASS)
client.tls_set(ca_certs="ca.crt", cert_reqs=ssl.CERT_REQUIRED)

def on_connect(c, _u, _f, rc, _p=None):
    global connected, subscribed
    if rc == 0:
        res = c.subscribe(ACK_TOPIC, qos=1)
        sub_ok = (res[0] == 0) if isinstance(res, tuple) else True
        with state_lock:
            connected = True
            subscribed = sub_ok
            # Sau reconnect: đẩy mốc gửi lại về ngay lập tức cho các mẫu đang chờ
            now_m = time.monotonic()
            for entry in pending.values():
                entry["next_retry_at"] = min(entry["next_retry_at"], now_m)
    else:
        with state_lock:
            connected = False
            subscribed = False

def on_disconnect(_c, _u, _f=None, _rc=None, _p=None):
    global connected, subscribed
    with state_lock:
        connected = False
        subscribed = False

def on_message(_c, _u, msg):
    global auth_revoked
    try:
        ack = json.loads(msg.payload.decode("utf-8"))
    except Exception:
        return
    key = (ack.get("boot_id"), ack.get("seq"))
    status = str(ack.get("status", "")).upper()
    code = int(ack.get("code") or 0)
    retryable = bool(ack.get("retryable", False))

    with state_lock:
        if status in ("ACCEPTED", "DUPLICATE_IGNORED"):
            if pending.pop(key, None) is not None:
                stats["saved"] += 1
        elif status == "CONFLICT" or code == 409:
            if pending.pop(key, None) is not None:
                stats["conflicts"] += 1
        elif code in (400, 401, 403, 422) or (status in ("REJECTED", "ERROR") and not retryable and code not in (429, 500, 502, 503, 504)):
            if pending.pop(key, None) is not None:
                stats["permanent_errors"] += 1
            if code in (401, 403):
                auth_revoked = True
        else:
            # Lỗi tạm thời (429/5xx/RETRY_LATER): giữ nguyên trong pending và lùi thời gian thử lại
            entry = pending.get(key)
            if entry is not None:
                wait_sec = float(ack.get("retry_after_sec") or min(MAX_BACKOFF_SEC, ACK_TIMEOUT_SEC * (2 ** max(0, entry["attempts"] - 1))))
                entry["next_retry_at"] = time.monotonic() + wait_sec

client.on_connect = on_connect
client.on_message = on_message
client.on_disconnect = on_disconnect
client.connect("${opts.mqttBrokerHost}", ${opts.mqttBrokerPort}, keepalive=60)
client.loop_start()

# Chờ đăng ký kênh /ack thành công trước khi bắt đầu phát dữ liệu
while True:
    with state_lock:
        if subscribed:
            break
    time.sleep(0.05)

boot_id = f"boot-{uuid.uuid4().hex[:8]}"
seq = 0
next_tick = time.monotonic()

while True:
    now_mono = time.monotonic()
    sample = {
        "boot_id": boot_id,
        "seq": seq,
        "measured_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "metrics": ${metricsJson},
    }
    raw = json.dumps(sample)
    key = (boot_id, seq)
    seq += 1

    to_publish = []
    with state_lock:
        if len(pending) >= MAX_PENDING:
            pending.popitem(last=False)
            stats["dropped_gap_count"] += 1
        pending[key] = {
            "sample": sample,
            "raw": raw,
            "attempts": 0,
            "next_retry_at": now_mono,
        }
        can_send = connected and subscribed and not auth_revoked
        if can_send:
            # 1. Ưu tiên phát mẫu mới đúng nhịp 1 Hz
            new_entry = pending[key]
            new_entry["attempts"] = 1
            new_entry["next_retry_at"] = now_mono + ACK_TIMEOUT_SEC
            to_publish.append((key, new_entry["raw"], False))

            # 2. Gửi bù tối đa MAX_RETRY_PER_TICK mẫu cũ quá hạn ACK (giữ nguyên nội dung gốc)
            retries_picked = 0
            for pkey, entry in pending.items():
                if pkey == key:
                    continue
                if retries_picked >= MAX_RETRY_PER_TICK:
                    break
                if now_mono >= entry["next_retry_at"]:
                    entry["attempts"] += 1
                    delay = min(MAX_BACKOFF_SEC, ACK_TIMEOUT_SEC * (2 ** max(0, entry["attempts"] - 1)))
                    entry["next_retry_at"] = now_mono + delay
                    to_publish.append((pkey, entry["raw"], True))
                    retries_picked += 1

    for pkey, payload_raw, is_retry in to_publish:
        info = client.publish(TELEMETRY_TOPIC, payload_raw, qos=1, retain=False)
        if getattr(info, "rc", 0) == 0:
            if is_retry:
                with state_lock:
                    stats["retries"] += 1
        else:
            # Phát lỗi ở lớp mạng: đẩy sớm lịch gửi lại ở chu kỳ sau
            with state_lock:
                entry = pending.get(pkey)
                if entry is not None:
                    entry["next_retry_at"] = time.monotonic() + 1.0

    next_tick += INTERVAL_SEC
    time.sleep(max(0.0, next_tick - time.monotonic()))`;
  }

  // ESP32 Arduino C++ 1 Hz with NTP sync, monotonic timer & bounded RAM ring buffer (PR13)
  const escapedMetrics = metricsJson.replace(/"/g, '\\"');
  return `// AgriMind v2 · ESP32 1 Hz (${opts.displayCode} · UUID: ${opts.deviceId})
// LƯU Ý GIỚI HẠN BỘ ĐỆM: Mã mẫu này lưu hàng đợi gửi bù trong RAM (tối đa QUEUE_CAP = 30 mẫu).
// Khi mất điện hoặc reset chip, mẫu chưa gửi trong RAM sẽ mất. Nếu cần lưu bền khi mất điện,
// dùng LittleFS theo lô và giới hạn tần suất ghi Flash để tránh mòn bộ nhớ.
// Tách Wi-Fi và khóa bí mật vào tệp secrets.h (KHÔNG đưa lên Git).
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <time.h>
#include "secrets.h" // WIFI_SSID, WIFI_PASS, AGRIMIND_DEVICE_KEY, ROOT_CA_PEM

const char* INGEST_URL = "${ingestUrl}";
const uint32_t SAMPLE_INTERVAL_MS = ${intervalMs};
const size_t QUEUE_CAP = 30; // Bộ đệm RAM 30 giây ở nhịp 1 Hz

struct SampleItem {
  uint32_t seq;
  String body;
};

SampleItem ringBuf[QUEUE_CAP];
size_t qHead = 0, qTail = 0, qCount = 0;
uint32_t nextSeq = 0;
uint32_t savedCount = 0, conflictCount = 0, droppedGapCount = 0;
bool authRevoked = false;
String bootId;
uint32_t nextTickMs = 0;

void enqueueSample(const String& isoTime) {
  uint32_t curSeq = nextSeq++; // Chỉ cấp seq khi đưa vào hàng đợi bền của phiên
  String body = "{\\"boot_id\\":\\"" + bootId + "\\",\\"seq\\":" + String(curSeq) +
                ",\\"measured_at\\":\\"" + isoTime +
                "\\",\\"metrics\\":${escapedMetrics}}";
  if (qCount >= QUEUE_CAP) {
    qHead = (qHead + 1) % QUEUE_CAP; // Đẩy mẫu cũ nhất khi RAM đầy và ghi nhận khoảng trống
    qCount--;
    droppedGapCount++;
  }
  ringBuf[qTail] = { curSeq, body };
  qTail = (qTail + 1) % QUEUE_CAP;
  qCount++;
}

void flushPending(uint8_t maxPerTick) {
  if (authRevoked || WiFi.status() != WL_CONNECTED) return;
  for (uint8_t i = 0; i < maxPerTick && qCount > 0; i++) {
    SampleItem& item = ringBuf[qHead];
    HTTPClient http;
    http.setReuse(true);
    http.setTimeout(2500);
    http.begin(INGEST_URL);
    http.addHeader("Content-Type", "application/json");
    http.addHeader("X-Device-Key", AGRIMIND_DEVICE_KEY);
    int code = http.POST(item.body);
    http.end();

    if (code == 200 || code == 202) {
      qHead = (qHead + 1) % QUEUE_CAP;
      qCount--;
      savedCount++;
    } else if (code == 409) {
      qHead = (qHead + 1) % QUEUE_CAP;
      qCount--;
      conflictCount++;
      Serial.printf("[AgriMind v2] CONFLICT 409 seq=%u (không tính đã lưu)\\n", item.seq);
    } else if (code == 400 || code == 401 || code == 403 || code == 422) {
      qHead = (qHead + 1) % QUEUE_CAP;
      qCount--;
      if (code == 401 || code == 403) authRevoked = true;
      Serial.printf("[AgriMind v2] PERMANENT ERROR %d seq=%u\\n", code, item.seq);
      break;
    } else {
      // Lỗi tạm thời (<=0, 429, 5xx): GIỮ NGUYÊN (boot_id, seq, measured_at, metrics) để thử lại
      break;
    }
  }
}

void setup() {
  Serial.begin(115200);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) delay(250);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  bootId = "esp32-" + String((uint32_t)esp_random(), HEX);
  nextTickMs = millis();
}

void loop() {
  if ((int32_t)(millis() - nextTickMs) < 0) { delay(5); return; }
  nextTickMs += SAMPLE_INTERVAL_MS; // Lịch đơn điệu giữ nhịp 1 Hz

  struct tm timeinfo;
  if (!getLocalTime(&timeinfo)) return;
  char isoTime[32];
  strftime(isoTime, sizeof(isoTime), "%Y-%m-%dT%H:%M:%SZ", &timeinfo);

  enqueueSample(String(isoTime));
  flushPending(2); // Tối đa 2 mẫu/chu kỳ (1 mẫu mới + 1 mẫu bù)
}`;
}
