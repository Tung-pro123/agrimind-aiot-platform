# PR34 · Bằng chứng sửa GS04 (Chỉ phát MQTT sau khi nhận SUBACK xác nhận kênh `/ack`)

Ngày: 24/12/2026 · Mốc trước sửa: `0aff027` · Phạm vi: `iotSnippets.ts`, `test_pr13_retry.py`, `review_mqtt_ack.py`, `review_after_pr32.py`, `test_pr34_live_exported_snippets.mjs`, `compose.v2-test.yaml`.

## 1. Tái hiện trước khi sửa (`baseline_before_pr34.json`)

- Lệnh: `python -X utf8 -B docs/testing/iot-v2/review_after_pr32.py`
- Kết quả tại `cf07598`: `test_no_publish_until_broker_confirms_ack_subscription` **FAIL** — phát `[(0.0, 0), (1.0, 1), (2.0, 2)]` khi `subscribe()` chỉ trả về mã cục bộ `rc=0` mà broker chưa gửi `SUBACK` (`on_subscribe`).

## 2. Thay đổi triển khai

1. **`generateV2OneHzSnippet("mqtt", ...)`** ([iotSnippets.ts](../../../Smurf/services/web-frontend/src/app/lib/iotSnippets.ts)):
   - Tách rõ 4 tầng: gọi `subscribe()` cục bộ → `SUBACK` xác nhận kênh `/ack` (`on_subscribe`) → truyền QoS 1 → ACK ứng dụng đã lưu DB (`on_message`).
   - Tại `on_connect`: tăng `conn_gen`, đặt `subscribed = False`, lưu `pending_sub_mid` & `pending_sub_gen` của phiên hiện tại, xử lý cả race khi `SUBACK` localhost đến cực nhanh (`early_subacks`).
   - Chỉ đặt `subscribed = True` khi `on_subscribe` khớp `mid == pending_sub_mid`, đúng `conn_gen` và mã cấp quyền hợp lệ (`0/1/2`, không lỗi `>= 128` / `is_failure`).
   - Khi bị từ chối (`0x80`) hoặc hết `SUBACK_TIMEOUT_SEC = 10s`: giữ `subscribed = False` (`0` lần phát telemetry), in cảnh báo rõ cho người cài đặt và thử đăng ký lại định kỳ; trong lúc chờ vẫn lấy mẫu 1 Hz vào hàng đợi giới hạn `MAX_PENDING = 300`.
   - Khi `reconnect`: xóa trạng thái đăng ký cũ, bỏ qua `SUBACK` muộn từ phiên trước (`stale_subacks_ignored`), và bỏ qua ACK ứng dụng sai phiên/trùng lặp (`stale_acks_ignored`).
   - Hỗ trợ `AGRIMIND_CA_CERT` (mặc định `ca.crt`) để chạy trực tiếp mã xuất từ web với broker TLS cục bộ.
2. **Nâng cấp mock & kiểm thử:**
   - [test_pr13_retry.py](../../../Smurf/tools/iot-v2-test/test_pr13_retry.py): `run_mqtt_sim(..., auto_suback=True)` cấp `SUBACK` trong ca thường, dành `auto_suback=False` cho ca âm; bổ sung `test_pr34_mqtt_suback_gating_rejection_wrong_mid_reconnect_and_ack_edges`.
   - [review_mqtt_ack.py](../review_mqtt_ack.py): phát `on_subscribe` cấp QoS 1 trong ca thường; giữ nguyên kiểm tra mất ACK mẫu đầu (`120 / 121 / 2`).
   - [review_after_pr32.py](../review_after_pr32.py): gọi `run_mqtt_sim(..., auto_suback=False)` cho ca âm không SUBACK.
   - [compose.v2-test.yaml](../../../docs/engineering/compose.v2-test.yaml): khởi tạo `LAST` từ `.reload_seq` trước vòng lặp `mosquitto-v2` để tránh gửi `SIGHUP` (exit `129`) khi Mosquitto vừa khởi động lại sau restart Docker.

## 3. Kết quả kiểm thử sau sửa (`pr34_evidence.json`)

### 3.1 Ma trận mô phỏng ngoại tuyến trên đúng mã `generateV2OneHzSnippet("mqtt", ...)`

| Kịch bản | Số lần phát trước SUBACK | Kết quả chi tiết | Trạng thái |
| --- | ---: | --- | --- |
| Không có `SUBACK` (`12s`) | **`0`** | Đệm `12` mẫu trong `pending`, `subackTimeouts=1`, tự gọi `subscribe` lần 2 | **PASS** |
| Broker từ chối `SUBACK` (`0x80`, `4s`) | **`0`** | `subackRejected=1`, đệm `4` mẫu trong `pending` | **PASS** |
| Sai `mid=999` rồi đúng `mid` ở `t=3s` | **`0`** | `staleSubacksIgnored=1`, `subackOk=1`, lưu đủ **`12/12`**, `pending=0` | **PASS** |
| Reconnect + `SUBACK` cũ + mất ACK + ACK sai `boot_id` | **`0`** | `staleSubacksIgnored=1`, `staleAcksIgnored=1`, `subackOk=2`, lưu đủ **`25/25`** (`0` trùng) | **PASS** |

### 3.2 Chạy trực tiếp **mã nguyên bản xuất từ web** trên Docker stack thật (`agrimind_v2_test`)

| Giao thức (chạy nguyên mã `generateV2OneHzSnippet(...)`) | Thiết bị thử mới | Kết quả client | Đối soát PostgreSQL | Trạng thái |
| --- | --- | --- | --- | --- |
| **MQTT-TLS (`127.0.0.1:18883`, xác thực `ca.crt`)** | `4950d4c6-...` (`boot-b318968e`) | `suback_ok=1`, `measured=14`, `saved=14`, `pending=0` | `ingest_receipts=14`, `telemetry_raw=14` | **PASS (14/14)** |
| **HTTPS-TLS (TLS cục bộ xác thực `ca.crt` → `web-backend-v2`)** | `f0ba38ab-...` (`boot-b037cc8c`) | `measured=12`, `saved=12`, `pending=0` | `ingest_receipts=12`, `telemetry_raw=12` | **PASS (12/12)** |

- Bộ lệnh xác minh:
  - `python -X utf8 -B docs/testing/iot-v2/review_after_pr32.py` (**3/3 PASS**)
  - `python -X utf8 -B Smurf/tools/iot-v2-test/test_pr13_retry.py` (**7/7 PASS**)
  - `python -X utf8 -B docs/testing/iot-v2/review_mqtt_ack.py` (**PASS: `120 / 121 / 2`**)
  - `node Smurf/tools/iot-v2-test/test_pr34_live_exported_snippets.mjs` (**PASS**)

## 4. Giới hạn & Quay lui

- **Giới hạn:** Phần cứng bo mạch **ESP32 thật (`T16`)** vẫn **CHƯA KIỂM CHỨNG** (chỉ chứng minh trên mã Python xuất từ web chạy với broker Mosquitto TLS cục bộ và máy chủ HTTPS TLS cục bộ).
- **Quay lui:** `git revert <merge-commit-pr34>` và build lại `web-frontend-v2`.
