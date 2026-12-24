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
    return `"""AgriMind v2 · Bộ gửi 1 Hz tách luồng lấy mẫu và luồng gửi HTTPS.

Nguyên tắc:
- Luồng đo (chính) dùng đồng hồ đơn điệu time.monotonic() và ghi giờ UTC đúng thời điểm đọc.
- Luồng gửi duy nhất (1 worker thread, KHÔNG tạo luồng theo từng mẫu) gửi từ hàng đợi giới hạn MAX_PENDING=300.
- Cố định bất biến (boot_id, seq, measured_at, metrics) trước khi đưa vào hàng đợi để gửi lại không làm đổi dữ liệu gốc.
- Nếu tiến trình bị treo vượt quá INTERVAL_SEC, ghi nhận số mốc bỏ lỡ (missed_ticks) và KHÔNG tạo mẫu giả lấp chỗ trống.
- Khi mạng phục hồi, gửi bù nhanh hơn nhịp đo (tối đa 2 mẫu/giây, tôn trọng ngưỡng 2,5 mẫu/giây của máy chủ).
- Tách lỗi tạm thời (429/5xx/mất mạng/timeout -> giữ mẫu và giãn cách) khỏi 409 (xung đột) và 400/401/403/422 (vĩnh viễn).
- Có thể đặt AGRIMIND_CA_CERT=/duong/dan/ca.crt khi dùng chứng chỉ TLS cục bộ/nội bộ.
"""
import os, threading, time, uuid
from collections import deque
from datetime import datetime, timezone
import requests

INGEST_URL = "${ingestUrl}"
DEVICE_KEY = os.environ["AGRIMIND_DEVICE_KEY"]  # Đặt qua biến môi trường, không lưu cứng
CA_CERT = os.environ.get("AGRIMIND_CA_CERT") or True
INTERVAL_SEC = ${intervalSec}
HTTP_TIMEOUT_SEC = 3.0
MIN_SEND_INTERVAL_SEC = 0.5  # Tối đa 2 mẫu/giây khi gửi bù (< 2,5 mẫu/giây phía máy chủ)
MAX_BACKOFF_SEC = 30.0
MAX_PENDING = 300
BOOT_ID = f"boot-{uuid.uuid4().hex[:8]}"

state_lock = threading.Lock()
queue_cond = threading.Condition(state_lock)
stop_event = threading.Event()
pending = deque()
stats = {
    "measured": 0,
    "pending": 0,
    "saved": 0,
    "retries": 0,
    "conflicts": 0,
    "permanent_errors": 0,
    "rejected": 0,
    "dropped_gap_count": 0,
    "missed_ticks": 0,
    "auth_revoked": False,
}


def read_sensor_metrics():
    return dict(${metricsJson})


def _extract_retry_after(response, fallback_sec):
    hdr = response.headers.get("Retry-After") if getattr(response, "headers", None) else None
    if hdr is not None:
        try:
            return float(hdr)
        except (TypeError, ValueError):
            pass
    try:
        body = response.json()
        if isinstance(body, dict) and body.get("retry_after_sec") is not None:
            return float(body["retry_after_sec"])
    except Exception:
        pass
    return fallback_sec


def sender_loop():
    session = requests.Session()
    session.verify = CA_CERT
    backoff_sec = 1.0
    backoff_until = 0.0
    next_send_at = 0.0

    while True:
        with queue_cond:
            while not stop_event.is_set():
                if stats["auth_revoked"] or not pending:
                    queue_cond.wait(timeout=None)
                    continue
                now_mono = time.monotonic()
                wait_for = max(backoff_until - now_mono, next_send_at - now_mono)
                if wait_for > 0.0:
                    queue_cond.wait(timeout=wait_for)
                    continue
                item = pending[0]
                item_key = (item["boot_id"], item["seq"])
                break
            else:
                break

        try:
            r = session.post(
                INGEST_URL,
                headers={"Content-Type": "application/json", "X-Device-Key": DEVICE_KEY},
                json=item,
                timeout=HTTP_TIMEOUT_SEC,
            )
            status_code = r.status_code
            now_done = time.monotonic()

            with queue_cond:
                head_matches = bool(pending) and (pending[0]["boot_id"], pending[0]["seq"]) == item_key
                if status_code in (200, 202):
                    if head_matches:
                        pending.popleft()
                    stats["saved"] += 1
                    stats["pending"] = len(pending)
                    backoff_sec = 1.0
                    backoff_until = 0.0
                    next_send_at = now_done + MIN_SEND_INTERVAL_SEC
                elif status_code == 409:
                    if head_matches:
                        pending.popleft()
                    stats["conflicts"] += 1
                    stats["rejected"] += 1
                    stats["pending"] = len(pending)
                    next_send_at = now_done + MIN_SEND_INTERVAL_SEC
                    print(f"[CONFLICT 409] Xung đột boot_id={item['boot_id']} seq={item['seq']}: {getattr(r, 'text', '')}")
                elif status_code in (400, 401, 403, 422):
                    if head_matches:
                        pending.popleft()
                    stats["permanent_errors"] += 1
                    stats["rejected"] += 1
                    stats["pending"] = len(pending)
                    print(f"[PERMANENT {status_code}] Bỏ mẫu seq={item['seq']}: {getattr(r, 'text', '')}")
                    if status_code in (401, 403):
                        stats["auth_revoked"] = True
                        print(
                            "[AUTH] Khóa thiết bị bị từ chối hoặc đã thu hồi. "
                            "Vào trang Kết nối thiết bị (/settings) -> bấm Thay khóa, cập nhật AGRIMIND_DEVICE_KEY rồi chạy lại."
                        )
                elif status_code == 429 or status_code >= 500:
                    stats["retries"] += 1
                    retry_after = _extract_retry_after(r, backoff_sec)
                    backoff_until = now_done + min(MAX_BACKOFF_SEC, max(1.0, retry_after))
                    backoff_sec = min(MAX_BACKOFF_SEC, backoff_sec * 2.0)
                else:
                    stats["retries"] += 1
                    backoff_until = now_done + backoff_sec
                    backoff_sec = min(MAX_BACKOFF_SEC, backoff_sec * 2.0)
        except requests.RequestException:
            now_err = time.monotonic()
            with queue_cond:
                stats["retries"] += 1
                backoff_until = now_err + backoff_sec
                backoff_sec = min(MAX_BACKOFF_SEC, backoff_sec * 2.0)


def sampler_loop():
    seq = 0
    next_tick = time.monotonic()
    while not stop_event.is_set():
        now_mono = time.monotonic()
        if now_mono - next_tick >= INTERVAL_SEC:
            skipped = int((now_mono - next_tick) // INTERVAL_SEC)
            with queue_cond:
                stats["missed_ticks"] += skipped
            next_tick += skipped * INTERVAL_SEC

        sample = {
            "boot_id": BOOT_ID,
            "seq": seq,
            "measured_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "metrics": read_sensor_metrics(),
        }
        seq += 1

        with queue_cond:
            stats["measured"] += 1
            if len(pending) >= MAX_PENDING:
                dropped = pending.popleft()
                stats["dropped_gap_count"] += 1
                print(
                    f"[GAP] Hàng đợi đầy ({MAX_PENDING}), bỏ mẫu cũ seq={dropped['seq']} "
                    f"(tổng mất={stats['dropped_gap_count']})"
                )
            pending.append(sample)
            stats["pending"] = len(pending)
            queue_cond.notify()

        next_tick += INTERVAL_SEC
        sleep_sec = next_tick - time.monotonic()
        if sleep_sec > 0.0:
            time.sleep(sleep_sec)


if __name__ == "__main__":
    sender_thread = threading.Thread(target=sender_loop, name="agrimind-https-sender", daemon=True)
    sender_thread.start()
    try:
        sampler_loop()
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        with queue_cond:
            queue_cond.notify_all()
        sender_thread.join(timeout=2.0)`;
  }

  if (lang === "mqtt") {
    return `"""AgriMind v2 · MQTT qua TLS (${opts.mqttBrokerHost}:${opts.mqttBrokerPort}) có xác nhận SUBACK, hàng đợi chờ /ack và gửi bù.

Nguyên tắc:
- Tách biệt hoàn toàn: (a) gọi subscribe cục bộ, (b) SUBACK từ broker xác nhận kênh /ack, (c) truyền QoS 1, (d) ACK ứng dụng đã lưu DB.
- Tại on_connect luôn đặt subscribed=False, tăng conn_gen và lưu pending_sub_mid; CHỈ sẵn sàng phát khi on_subscribe khớp đúng mid, đúng phiên và mã thành công (QoS 0/1/2).
- Khi reconnect, hủy trạng thái đăng ký cũ, bỏ qua on_subscribe đến muộn từ phiên trước và báo cảnh báo nếu hết SUBACK_TIMEOUT_SEC.
- Trong lúc chờ SUBACK hoặc mất mạng vẫn lấy mẫu đúng nhịp vào hàng đợi giới hạn MAX_PENDING=300 (không phát telemetry khi chưa có SUBACK).
- Chỉ xóa khỏi pending khi nhận ACK ứng dụng ACCEPTED hoặc DUPLICATE_IGNORED cho đúng (boot_id, seq).
- Tách xung đột 409 và lỗi cấu hình/schema vĩnh viễn (400/401/403/422) khỏi lỗi tạm thời (429/5xx/mất mạng).
"""
import json, os, ssl, threading, time, uuid
from collections import OrderedDict
from datetime import datetime, timezone
import paho.mqtt.client as mqtt

DEVICE_UUID = "${opts.deviceId}"
MQTT_USER = "${opts.mqttUsername || "<MQTT_USERNAME_DUOC_CAP>"}"
MQTT_PASS = os.environ["AGRIMIND_MQTT_SECRET"]  # Không ghi cứng vào file
CA_CERT = os.environ.get("AGRIMIND_CA_CERT", "ca.crt")
TELEMETRY_TOPIC = f"agrimind/v2/devices/{DEVICE_UUID}/telemetry"
ACK_TOPIC = f"agrimind/v2/devices/{DEVICE_UUID}/ack"

INTERVAL_SEC = ${intervalSec}
SUBACK_TIMEOUT_SEC = 10.0
ACK_TIMEOUT_SEC = 5.0
MAX_BACKOFF_SEC = 30.0
MAX_PENDING = 300
MAX_CATCHUP_PER_TICK = 1  # 1 mẫu mới + tối đa 1 mẫu bù/giây <= 2 mẫu/giây (< hạn mức 2,5/s)

state_lock = threading.Lock()
pending = OrderedDict()  # (boot_id, seq) -> {sample, raw, attempts, next_retry_at}
connected = False
subscribed = False
conn_gen = 0
pending_sub_mid = None
pending_sub_gen = None
sub_requested_at = None
early_subacks = {}  # (conn_gen, mid) -> reason_code_list (tránh race khi SUBACK đến trước khi subscribe() trả về)
auth_revoked = False
stats = {
    "measured": 0,
    "pending": 0,
    "saved": 0,
    "conflicts": 0,
    "permanent_errors": 0,
    "rejected": 0,
    "dropped_gap_count": 0,
    "missed_ticks": 0,
    "retries": 0,
    "suback_ok": 0,
    "suback_rejected": 0,
    "suback_timeouts": 0,
    "stale_subacks_ignored": 0,
    "stale_acks_ignored": 0,
}


def _rc_is_ok(rc):
    if getattr(rc, "is_failure", False):
        return False
    val = getattr(rc, "value", rc)
    try:
        return int(val) == 0
    except (TypeError, ValueError):
        return False


def _suback_granted(reason_code_list):
    if not reason_code_list:
        return False
    for rc in reason_code_list:
        if getattr(rc, "is_failure", False):
            return False
        val = getattr(rc, "value", rc)
        try:
            iv = int(val)
            if iv < 0 or iv >= 128:
                return False
        except (TypeError, ValueError):
            return False
    return True


def _apply_suback_locked(reason_code_list):
    global subscribed, pending_sub_mid, pending_sub_gen
    pending_sub_mid = None
    pending_sub_gen = None
    if _suback_granted(reason_code_list):
        subscribed = True
        stats["suback_ok"] += 1
        now_m = time.monotonic()
        for entry in pending.values():
            entry["next_retry_at"] = min(entry["next_retry_at"], now_m)
    else:
        subscribed = False
        stats["suback_rejected"] += 1
        print(
            f"[MQTT] Broker từ chối đăng ký kênh {ACK_TOPIC} (codes={reason_code_list}). "
            "Kiểm tra quyền ACL hoặc khóa thiết bị tại /settings."
        )


def _request_ack_subscription(c, now_mono):
    global subscribed, pending_sub_mid, pending_sub_gen, sub_requested_at
    with state_lock:
        subscribed = False
        pending_sub_mid = None
        pending_sub_gen = None
        if not connected:
            return
        cur_gen = conn_gen
        sub_requested_at = now_mono
    res = c.subscribe(ACK_TOPIC, qos=1)
    res_rc = res[0] if isinstance(res, tuple) and len(res) >= 1 else 0
    res_mid = res[1] if isinstance(res, tuple) and len(res) >= 2 else None
    with state_lock:
        if not connected or conn_gen != cur_gen:
            return
        if res_rc == 0 and res_mid is not None:
            early = early_subacks.pop((cur_gen, res_mid), None)
            if early is not None:
                _apply_suback_locked(early)
            else:
                pending_sub_mid = res_mid
                pending_sub_gen = cur_gen
                sub_requested_at = now_mono
        else:
            print(f"[MQTT] Không gửi được yêu cầu đăng ký {ACK_TOPIC} (rc={res_rc}, mid={res_mid}). Sẽ thử lại.")


client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"dev-{DEVICE_UUID[:12]}")
client.username_pw_set(MQTT_USER, MQTT_PASS)
client.tls_set(ca_certs=CA_CERT, cert_reqs=ssl.CERT_REQUIRED)


def on_connect(c, _u, _f, rc, _p=None):
    global connected, subscribed, conn_gen, pending_sub_mid, pending_sub_gen
    if _rc_is_ok(rc):
        with state_lock:
            conn_gen += 1
            connected = True
            subscribed = False
            pending_sub_mid = None
            pending_sub_gen = None
            early_subacks.clear()
        _request_ack_subscription(c, time.monotonic())
    else:
        with state_lock:
            conn_gen += 1
            connected = False
            subscribed = False
            pending_sub_mid = None
            pending_sub_gen = None
            early_subacks.clear()
        print(f"[MQTT] Kết nối broker thất bại (rc={rc}). Kiểm tra tài khoản/mật khẩu và chứng chỉ TLS.")


def on_subscribe(_c, _u, mid, reason_code_list, _p=None):
    with state_lock:
        if not connected:
            stats["stale_subacks_ignored"] += 1
            return
        if pending_sub_mid is None and not subscribed:
            if len(early_subacks) < 16:
                early_subacks[(conn_gen, mid)] = reason_code_list
            return
        if pending_sub_mid is None or pending_sub_gen != conn_gen or mid != pending_sub_mid:
            stats["stale_subacks_ignored"] += 1
            return
        _apply_suback_locked(reason_code_list)


def on_disconnect(_c, _u, _f=None, _rc=None, _p=None):
    global connected, subscribed, conn_gen, pending_sub_mid, pending_sub_gen
    with state_lock:
        conn_gen += 1
        connected = False
        subscribed = False
        pending_sub_mid = None
        pending_sub_gen = None
        early_subacks.clear()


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
                stats["pending"] = len(pending)
            else:
                stats["stale_acks_ignored"] += 1
        elif status == "CONFLICT" or code == 409:
            if pending.pop(key, None) is not None:
                stats["conflicts"] += 1
                stats["rejected"] += 1
                stats["pending"] = len(pending)
            else:
                stats["stale_acks_ignored"] += 1
        elif code in (400, 401, 403, 422) or (
            status in ("REJECTED", "ERROR") and not retryable and code not in (429, 500, 502, 503, 504)
        ):
            if pending.pop(key, None) is not None:
                stats["permanent_errors"] += 1
                stats["rejected"] += 1
                stats["pending"] = len(pending)
            else:
                stats["stale_acks_ignored"] += 1
            if code in (401, 403):
                auth_revoked = True
                print(
                    "[MQTT AUTH] Khóa MQTT bị từ chối/thu hồi. "
                    "Vào /settings -> Thay khóa, cập nhật AGRIMIND_MQTT_SECRET rồi khởi động lại."
                )
        else:
            # Lỗi tạm thời (429/5xx/RETRY_LATER): giữ nguyên trong pending và lùi thời gian thử lại
            entry = pending.get(key)
            if entry is not None:
                wait_sec = float(
                    ack.get("retry_after_sec")
                    or min(MAX_BACKOFF_SEC, ACK_TIMEOUT_SEC * (2 ** max(0, entry["attempts"] - 1)))
                )
                entry["next_retry_at"] = time.monotonic() + wait_sec


client.on_connect = on_connect
client.on_subscribe = on_subscribe
client.on_message = on_message
client.on_disconnect = on_disconnect
client.connect("${opts.mqttBrokerHost}", ${opts.mqttBrokerPort}, keepalive=60)
client.loop_start()

boot_id = f"boot-{uuid.uuid4().hex[:8]}"
seq = 0
next_tick = time.monotonic()

while True:
    now_mono = time.monotonic()
    if now_mono - next_tick >= INTERVAL_SEC:
        skipped = int((now_mono - next_tick) // INTERVAL_SEC)
        with state_lock:
            stats["missed_ticks"] += skipped
        next_tick += skipped * INTERVAL_SEC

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
    need_resubscribe = False
    with state_lock:
        stats["measured"] += 1
        if len(pending) >= MAX_PENDING:
            pending.popitem(last=False)
            stats["dropped_gap_count"] += 1
        pending[key] = {
            "sample": sample,
            "raw": raw,
            "attempts": 0,
            "next_retry_at": now_mono,
        }
        stats["pending"] = len(pending)

        if connected and not subscribed and not auth_revoked:
            if sub_requested_at is not None and (now_mono - sub_requested_at) >= SUBACK_TIMEOUT_SEC:
                stats["suback_timeouts"] += 1
                print(
                    f"[MQTT] Quá thời gian chờ SUBACK ({SUBACK_TIMEOUT_SEC}s) cho {ACK_TOPIC}. "
                    "Đang gửi lại yêu cầu đăng ký; kiểm tra broker/ACL nếu cảnh báo lặp lại."
                )
                need_resubscribe = True

        can_send = connected and subscribed and not auth_revoked
        if can_send:
            # 1. Ưu tiên phát mẫu mới đúng nhịp 1 Hz
            new_entry = pending[key]
            new_entry["attempts"] = 1
            new_entry["next_retry_at"] = now_mono + ACK_TIMEOUT_SEC
            to_publish.append((key, new_entry["raw"], False))

            # 2. Gửi bù mẫu chờ (từ lúc chờ SUBACK/mất mạng hoặc quá hạn ACK), tối đa MAX_CATCHUP_PER_TICK/nhịp
            catchup_picked = 0
            for pkey, entry in pending.items():
                if pkey == key:
                    continue
                if catchup_picked >= MAX_CATCHUP_PER_TICK:
                    break
                if now_mono >= entry["next_retry_at"]:
                    is_retry = entry["attempts"] > 0
                    entry["attempts"] += 1
                    delay = min(MAX_BACKOFF_SEC, ACK_TIMEOUT_SEC * (2 ** max(0, entry["attempts"] - 1)))
                    entry["next_retry_at"] = now_mono + delay
                    to_publish.append((pkey, entry["raw"], is_retry))
                    catchup_picked += 1

    if need_resubscribe:
        _request_ack_subscription(client, now_mono)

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
    sleep_sec = next_tick - time.monotonic()
    if sleep_sec > 0.0:
        time.sleep(sleep_sec)`;
  }

  // ESP32 Arduino C++ 1 Hz with NTP sync, FreeRTOS decoupled sampler/sender & bounded RAM ring buffer (PR33)
  const escapedMetrics = metricsJson.replace(/"/g, '\\"');
  return `// AgriMind v2 · ESP32 1 Hz (${opts.displayCode} · UUID: ${opts.deviceId})
// KIẾN TRÚC TÁCH TÁC VỤ (FreeRTOS):
// - loop() (Core 1): lấy mẫu đúng nhịp đơn điệu, không chờ HTTP POST; ghi nhận missedTicksCount nếu bị trễ thực.
// - senderTask (Core 0): 1 tác vụ gửi duy nhất đọc từ hàng đợi vòng RAM bảo vệ bằng mutex, gửi bù tối đa 2 mẫu/giây.
// LƯU Ý GIỚI HẠN:
// - Hàng đợi gửi bù nằm trong RAM (QUEUE_CAP = 30 mẫu ≈ 30 giây ở 1 Hz) — mất điện/reset sẽ mất mẫu chưa gửi.
// - Mã mẫu này cần kiểm thử trực tiếp trên bo mạch ESP32 thật kèm chứng chỉ ROOT_CA_PEM (chưa kiểm chứng phần cứng T16).
// - Tách Wi-Fi và khóa bí mật vào tệp secrets.h (KHÔNG đưa lên Git).
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <time.h>
#include "secrets.h" // WIFI_SSID, WIFI_PASS, AGRIMIND_DEVICE_KEY, ROOT_CA_PEM

const char* INGEST_URL = "${ingestUrl}";
const uint32_t SAMPLE_INTERVAL_MS = ${intervalMs};
const uint32_t MIN_SEND_INTERVAL_MS = 500; // Tối đa 2 mẫu/giây khi gửi bù
const size_t QUEUE_CAP = 30; // Bộ đệm RAM 30 giây ở nhịp 1 Hz

struct SampleItem {
  uint32_t seq;
  String body;
};

SampleItem ringBuf[QUEUE_CAP];
size_t qHead = 0, qTail = 0, qCount = 0;
uint32_t nextSeq = 0;
uint32_t measuredCount = 0, savedCount = 0, retryCount = 0;
uint32_t conflictCount = 0, permanentErrorCount = 0, droppedGapCount = 0, missedTicksCount = 0;
bool authRevoked = false;
String bootId;
uint32_t nextTickMs = 0;
SemaphoreHandle_t queueMutex = nullptr;

void enqueueSample(const String& isoTime) {
  if (!queueMutex) return;
  xSemaphoreTake(queueMutex, portMAX_DELAY);
  uint32_t curSeq = nextSeq++; // Cố định (boot_id, seq, measured_at, metrics) trước khi gửi
  String body = "{\\"boot_id\\":\\"" + bootId + "\\",\\"seq\\":" + String(curSeq) +
                ",\\"measured_at\\":\\"" + isoTime +
                "\\",\\"metrics\\":${escapedMetrics}}";
  measuredCount++;
  if (qCount >= QUEUE_CAP) {
    qHead = (qHead + 1) % QUEUE_CAP; // Đẩy mẫu cũ nhất khi RAM đầy và ghi nhận khoảng trống
    qCount--;
    droppedGapCount++;
  }
  ringBuf[qTail] = { curSeq, body };
  qTail = (qTail + 1) % QUEUE_CAP;
  qCount++;
  xSemaphoreGive(queueMutex);
}

void senderTask(void* _pv) {
  uint32_t backoffMs = 1000;
  for (;;) {
    bool hasItem = false;
    bool pausedAuth = false;
    SampleItem current;

    xSemaphoreTake(queueMutex, portMAX_DELAY);
    pausedAuth = authRevoked;
    if (!pausedAuth && qCount > 0) {
      current = ringBuf[qHead];
      hasItem = true;
    }
    xSemaphoreGive(queueMutex);

    if (pausedAuth || !hasItem || WiFi.status() != WL_CONNECTED) {
      vTaskDelay(pdMS_TO_TICKS(100));
      continue;
    }

    WiFiClientSecure client;
    client.setCACert(ROOT_CA_PEM);
    HTTPClient http;
    http.setReuse(true);
    http.setTimeout(3000);
    http.begin(client, INGEST_URL);
    http.addHeader("Content-Type", "application/json");
    http.addHeader("X-Device-Key", AGRIMIND_DEVICE_KEY);
    int code = http.POST(current.body);
    http.end();

    bool transientErr = false;
    xSemaphoreTake(queueMutex, portMAX_DELAY);
    bool headMatches = (qCount > 0 && ringBuf[qHead].seq == current.seq);
    if (code == 200 || code == 202) {
      if (headMatches) { qHead = (qHead + 1) % QUEUE_CAP; qCount--; }
      savedCount++;
      backoffMs = 1000;
    } else if (code == 409) {
      if (headMatches) { qHead = (qHead + 1) % QUEUE_CAP; qCount--; }
      conflictCount++;
      Serial.printf("[AgriMind v2] CONFLICT 409 seq=%u (không tính đã lưu)\\n", current.seq);
    } else if (code == 400 || code == 401 || code == 403 || code == 422) {
      if (headMatches) { qHead = (qHead + 1) % QUEUE_CAP; qCount--; }
      permanentErrorCount++;
      if (code == 401 || code == 403) {
        authRevoked = true;
        Serial.println("[AgriMind v2] Khóa bị thu hồi — vào /settings bấm Thay khóa và cập nhật secrets.h");
      }
    } else {
      // Lỗi tạm thời (<=0, 429, 5xx): GIỮ NGUYÊN (boot_id, seq, measured_at, metrics) để thử lại
      retryCount++;
      transientErr = true;
    }
    xSemaphoreGive(queueMutex);

    if (transientErr) {
      vTaskDelay(pdMS_TO_TICKS(backoffMs));
      backoffMs = backoffMs < 30000 ? backoffMs * 2 : 30000;
    } else {
      vTaskDelay(pdMS_TO_TICKS(MIN_SEND_INTERVAL_MS));
    }
  }
}

void setup() {
  Serial.begin(115200);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) delay(250);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  bootId = "esp32-" + String((uint32_t)esp_random(), HEX);
  queueMutex = xSemaphoreCreateMutex();
  xTaskCreatePinnedToCore(senderTask, "agrimind_sender", 8192, nullptr, 1, nullptr, 0);
  nextTickMs = millis();
}

void loop() {
  uint32_t nowMs = millis();
  if ((int32_t)(nowMs - nextTickMs) < 0) { delay(5); return; }
  uint32_t lateMs = nowMs - nextTickMs;
  if (lateMs >= SAMPLE_INTERVAL_MS) {
    uint32_t skipped = lateMs / SAMPLE_INTERVAL_MS;
    missedTicksCount += skipped; // Ghi nhận mốc bỏ lỡ, KHÔNG sinh mẫu giả
    nextTickMs += skipped * SAMPLE_INTERVAL_MS;
  }

  struct tm timeinfo;
  if (getLocalTime(&timeinfo, 20)) {
    char isoTime[32];
    strftime(isoTime, sizeof(isoTime), "%Y-%m-%dT%H:%M:%SZ", &timeinfo);
    enqueueSample(String(isoTime));
  }
  nextTickMs += SAMPLE_INTERVAL_MS; // Lịch đơn điệu tách biệt hoàn toàn với HTTP POST
}`;
}
