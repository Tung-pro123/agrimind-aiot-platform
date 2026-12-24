# PR33 · Bằng chứng sửa GS03 (Tách luồng lấy mẫu 1 Hz khỏi luồng gửi HTTPS)

Ngày: 24/12/2026 · Mốc trước sửa: `cf07598` · Phạm vi: `iotSnippets.ts`, `MultiTenantOnboardingHub.tsx`, `test_pr13_retry.py`, `test_pr33_https_timing.py`, `review_after_pr32.py`.

## 1. Tái hiện trước khi sửa (`baseline_before_pr33.json`)

- Lệnh: `python -X utf8 -B docs/testing/iot-v2/review_after_pr32.py`
- Kết quả tại `cf07598`:
  - `test_fast_http_control` (`50 ms`): PASS `[0.0 .. 9.0]`
  - `test_slow_http_does_not_change_sensor_clock` (`2,8 s` ở `seq=0`): **FAIL** — 10 mốc đọc bị dồn thành `[0.0, 2.801, 2.802, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0]` do vòng lặp đơn luồng chờ `session.post()`.

## 2. Thay đổi triển khai

1. **`generateV2OneHzSnippet("python", ...)`** ([iotSnippets.ts](../../../Smurf/services/web-frontend/src/app/lib/iotSnippets.ts)):
   - Tách thành **luồng đo chính (`sampler_loop`)** dùng `time.monotonic()` & ghi `measured_at` UTC đúng thời điểm đọc, và **1 luồng gửi duy nhất (`sender_loop`)** đồng bộ qua `threading.Condition(threading.Lock())` (không tạo luồng theo từng mẫu).
   - Cố định `(boot_id, seq, measured_at, metrics)` trước khi đưa vào hàng đợi giới hạn `MAX_PENDING=300`.
   - Khi tiến trình bị treo vượt `INTERVAL_SEC`: tăng `stats["missed_ticks"]` và nhảy tới mốc thật kế tiếp, **không tạo mẫu giả**.
   - Tách đếm `measured`, `pending`, `saved`, `retries`, `conflicts`, `permanent_errors`, `rejected`, `dropped_gap_count`, `missed_ticks`, `auth_revoked`.
   - Gửi bù tối đa `2 mẫu/giây` (`MIN_SEND_INTERVAL_SEC=0.5s`, nhanh hơn nhịp 1 Hz & 10s, tôn trọng hạn mức `2,5 mẫu/giây` phía máy chủ), đọc `Retry-After` cả từ header lẫn JSON `retry_after_sec`, hỗ trợ `AGRIMIND_CA_CERT` cho TLS cục bộ/nội bộ.
2. **`generateV2OneHzSnippet("esp32", ...)`**: tách `loop()` (Core 1) khỏi `senderTask` (Core 0, FreeRTOS `xTaskCreatePinnedToCore` + `xSemaphoreCreateMutex` + `missedTicksCount`).
3. **[MultiTenantOnboardingHub.tsx](../../../Smurf/services/web-frontend/src/app/components/MultiTenantOnboardingHub.tsx)**: bổ sung hướng dẫn xử lý ngay trên giao diện khi khóa bị thu hồi (`HTTP 401/403` / MQTT `REJECTED 401/403`) và lưu ý giới hạn ESP32 FreeRTOS RAM 30 mẫu.

## 3. Kết quả kiểm thử sau sửa (`pr33_evidence.json`)

| Kịch bản (chạy đúng mã từ `generateV2OneHzSnippet("python", ...)`) | Mốc đọc thực tế | Khoảng cách | Thống kê & kiểm tra | Kết quả |
| --- | --- | --- | --- | --- |
| `50 ms` đối chứng (`1 Hz`) | `[0..9]` | `1.0s` đều | `threadsCreated=1`, `measured=10`, `saved=10` | **PASS** |
| **`2,8 s` chậm ở `seq=0` (`1 Hz` · GS03)** | **`[0..9]`** | **`1.0s` đều** | `threadsCreated=1`, `measured=10`, `saved=10`, `missed_ticks=0` | **PASS** |
| Quá hạn `3,0 s` sau khi máy chủ đã lưu | `[0..13]` | `1.0s` đều | `retries=1`, gửi lại nguyên payload -> `200`, `saved=14`, DB duy nhất `14` | **PASS** |
| Mất mạng `30 s` + gửi bù (`1 Hz`) | `[0..94]` | `1.0s` đều | `pending=0`, `dropped_gap_count=0`, `saved=95`, `minPostInterval=0.5s` | **PASS** |
| Treo tiến trình `+4 s` tại `t=1` | `[0, 5, 6, 7, 8, 9]` | nhảy `5.0s` | `missed_ticks=4`, `measured=6`, **0 mẫu giả** | **PASS** |
| Tràn hàng đợi (`340 s` mất mạng) | `340` mẫu | `1.0s` đều | `len(pending)<=300`, `dropped_gap_count=40` | **PASS** |
| Ma trận `409 / 429 / 503 / 401` | `12` mẫu | `1.0s` đều | `conflicts=1`, `permanent_errors=1`, `retries=2`, `auth_revoked=True` | **PASS** |
| Chu kỳ `10 s` (`2,8 s` chậm & `30 s` mất mạng) | `[0, 10..90]` | `10.0s` đều | `measured=10`, `saved=10`, `pending=0` | **PASS** |

- Lệnh kiểm tra:
  - `python -X utf8 -B Smurf/tools/iot-v2-test/test_pr13_retry.py` (**6/6 PASS**)
  - `python -X utf8 -B Smurf/tools/iot-v2-test/test_pr33_https_timing.py` (**9/9 PASS**)
  - `python -X utf8 -B docs/testing/iot-v2/review_after_pr32.py` (cả 2 ca HTTP **PASS**; còn ca MQTT GS04 xử lý ở PR34)
  - `npx tsc --noEmit --incremental false` tại `Smurf/services/web-frontend` (**exit 0**)

## 4. Giới hạn & Quay lui

- **Giới hạn:** Các bài trên dùng đồng hồ ảo hai luồng trên đúng mã Python xuất từ web. Đoạn mã **ESP32 C++** mới chỉ kiểm tra cấu trúc tĩnh (chưa có `arduino-cli`/`pio`/`g++` trên máy Windows và **chưa có bo mạch ESP32 thật — `T16` vẫn `CHƯA KIỂM CHỨNG`**).
- **Quay lui:** `git revert <merge-commit-pr33>` và build lại `web-frontend-v2`.
