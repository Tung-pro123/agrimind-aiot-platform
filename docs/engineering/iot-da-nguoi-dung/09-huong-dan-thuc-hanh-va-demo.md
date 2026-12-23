# 9 · Hướng dẫn thực hành kết nối thiết bị (Python / ESP32) & Kịch bản demo hai tài khoản

[Quay về mục lục](README.md) · [Hướng dẫn kết nối gốc](02-ket-noi.md) · [Hồ sơ nghiệm thu](../../testing/iot-v2/bao-cao-nghiem-thu.md)

Tài liệu này hướng dẫn từng nút bấm cho người mới tự kết nối cảm biến vào AgriMind v2 (đa người dùng, 1 Hz), quy trình diễn tập mất mạng 30 giây / gửi bù / thay khóa / tạm dừng bằng Python qua HTTPS-TLS và MQTT-TLS, bảng đối chiếu thiết bị thật vs giả lập, và kịch bản demo hai tài khoản hoàn toàn tách biệt.

> [!IMPORTANT]
> **Phân biệt thiết bị thật với phần mềm mô phỏng:**
> - **Đã kiểm chứng thực tế trên stack dịch vụ thật (`agrimind_v2_test`):** Client **Python HTTPS-TLS** (TLS 1.3 cục bộ xác minh `ca.crt`), client **Python MQTT-TLS** (Mosquitto `127.0.0.1:18883` QoS 1 + kênh `/ack`), bộ gửi 100 thiết bị mô phỏng 1 Hz và trình duyệt Chrome thật.
> - **CHƯA KIỂM CHỨNG (`T16`):** **Bo mạch phần cứng ESP32 thật** chưa chạy thực địa do môi trường hiện tại không có phần cứng ESP32. Mã ESP32 mẫu trên giao diện `/settings` được cung cấp làm khung tham chiếu (bộ đệm RAM 30 mẫu ≈ 30 giây ở 1 Hz, mất khi mất điện).

---

## 1. Hành trình người mới: từ tài khoản trống đến mẫu đo 1 Hz đầu tiên

| Bước | Nút bấm / Đường dẫn | Đầu vào mẫu | Kết quả mong đợi trên giao diện |
| --- | --- | --- | --- |
| 1 | Mở `/login` → tab **Đăng ký** → **Tạo tài khoản** | Họ tên, Email mới, mật khẩu | Đăng nhập vào Dashboard trống (0 thiết bị — không tự chèn dữ liệu demo của người khác), góc trên hiển thị `Không gian riêng: tenant-<id>` |
| 2 | Bấm **Thiết bị → Kết nối thiết bị mới** (`/settings`) | — | Mở trang hướng dẫn 9 bước kèm banner cảnh báo địa chỉ cục bộ (`Chỉ dùng được trên máy chạy AgriMind` nếu chưa cấu hình HTTPS công khai) |
| 3 | **Bước 1 · Tạo trang trại** → **+ Thêm khu** → **Áp dụng** hồ sơ cây | `Vườn nhà`, `Khu A`, `Cà chua · Ra hoa (45–65%)` | Hiển thị khu vừa tạo kèm ngưỡng cây. Nếu chưa gán hồ sơ cây, hiện nhắc vẫn nối được thiết bị nhưng chẩn đoán ngưỡng sẽ chờ chọn hồ sơ |
| 4 | **Bước 2–4 · Thêm thiết bị** → **Cấp UUID & Thông tin kết nối** | Tên `Độ ẩm 01`, loại `Cảm biến đất`, chu kỳ `1` giây, chọn `HTTPS Webhook` hoặc `MQTT qua TLS`, ánh xạ `moisture → soil_moisture_pct (%)` | Hiện **thông số kết nối 1 lần** (`UUID`, `Secret`, và `MQTT User / Topic / ACK Topic` nếu chọn MQTT). Bí mật **không** lưu vào `localStorage` hay URL; bấm **Ẩn bí mật** sau khi sao chép |
| 5 | **Bước 6–7 · Xem trước ánh xạ** & **Gửi thử trên web (`source=test`)** | `{"moisture": 30.0, "soilTemp": 24.5}` | Xem trước hiển thị giá trị chuẩn hóa không ghi vào lịch sử thật. Bấm **Gửi thử** trả `receipt_id` nhưng trạng thái thiết bị thật vẫn giữ **Chờ mẫu đầu** (`WAITING_FIRST_SAMPLE`) |
| 6 | Chạy thiết bị Python (hoặc ESP32 khi có bo mạch) gửi mẫu thật (`source=live`) | `boot_id`, `seq`, `measured_at` (UTC ISO-8601), `metrics` | Nếu sau 10 giây chưa có mẫu, xem khung nhắc kiểm tra nguồn/mạng/NTP/khóa/JSON. Khi nhận mẫu đầu tiên, huy hiệu chuyển sang **Trực tuyến** (`ONLINE`) |
| 7 | Bấm **Đo tần suất 60 giây** | — | Hiện riêng **Tần suất thật (giờ nhận máy chủ)** vs **Chu kỳ đo (giờ thiết bị)**, số mẫu đã lưu DB, `outboxPending`, số `seq` thiếu, p95 và bảng 10 biên nhận gần nhất |
| 8 | Bấm **Mở bảng theo dõi** (`/`) | Chọn thẻ `Độ ẩm 01` | Xem số đo thời gian thực (1 Hz), đánh giá ngưỡng cây (`Thấp hơn ngưỡng` / `Trong ngưỡng` / `Cao hơn ngưỡng`), biểu đồ lịch sử, cảnh báo và trợ lý AI riêng |

![Giao diện kết nối thiết bị đã che bí mật](../../testing/iot-v2/pr32/01_onboarding_hub_redacted.png)

---

## 2. Quy trình thực hành Python (HTTPS-TLS & MQTT-TLS) và danh mục kiểm tra ESP32

### 2.1. Chạy diễn tập tự động bằng Python (đã kiểm chứng trên `agrimind_v2_test`)

Không bao giờ ghi cứng khóa thiết bị vào mã nguồn hoặc ảnh chụp — luôn truyền qua biến môi trường (`AGRIMIND_DEVICE_KEY` / `AGRIMIND_MQTT_SECRET`).

```powershell
# Chạy trọn bộ diễn tập PR32:
# - Python HTTPS-TLS (TLS 1.3 xác minh ca.crt): 5 mẫu live + ngắt mạng 30s đệm cục bộ 30 mẫu + gửi bù + reboot + gửi lặp idempotent
# - Python MQTT-TLS (127.0.0.1:18883 xác minh ca.crt): 5 mẫu live + ngắt mạng 30s đệm 30 mẫu + gửi bù + đối chiếu /ack + reboot
# - Xoay khóa (khóa cũ -> 401, khóa mới -> 202), Tạm dừng (403) / Mở lại (202), Mẫu cũ 15 phút (Dữ liệu cũ/OFFLINE) vs Mẫu mới (ONLINE)
# - Demo 2 tài khoản cùng tên thiết bị "Độ ẩm 01" + kiểm tra khách 401 + chụp 3 ảnh đã che bí mật
node Smurf/tools/iot-v2-test/test_pr32_onboarding_and_demo.mjs
```

### 2.2. Danh mục thực hành khi có bo mạch ESP32 thật (`T16` — CHƯA KIỂM CHỨNG)

1. Chuẩn bị điểm nhận HTTPS/MQTT có chứng chỉ TLS tin cậy trên cùng mạng LAN/Wi-Fi (không dùng `127.0.0.1`).
2. Cấu hình đồng bộ giờ NTP (`pool.ntp.org` / NTP nội bộ) trước khi gửi mẫu đầu để `measured_at` không lệch quá 5 phút.
3. Nạp `WIFI_SSID`, `WIFI_PASS`, `AGRIMIND_URL`, `DEVICE_KEY` (hoặc tài khoản MQTT) qua cấu hình riêng trên thiết bị — không commit vào Git.
4. Kiểm tra chu kỳ đọc cảm biến thật (ví dụ DHT22 cần ≥ 2 giây; cảm biến đất ADC hỗ trợ 1 Hz).
5. Thực hiện đủ 5 bài đo thực địa: chạy liên tục 10 phút → rút Wi-Fi 30 giây (ghi nhận giới hạn bộ đệm RAM 30 mẫu trên firmware mẫu) → cấp nguồn lại (đổi `boot_id`, `seq=0`) → xoay khóa trên web → tạm dừng thiết bị.

---

## 3. Kịch bản demo hai tài khoản độc lập (cùng tên thiết bị `"Độ ẩm 01"`)

| Hạng mục | Tài khoản A (`Anh An · Cà chua 45–65%`) | Tài khoản B (`Chị Bình · Nha đam 20–40%`) | Khách chưa đăng nhập |
| --- | --- | --- | --- |
| Tên thiết bị | `Độ ẩm 01` | `Độ ẩm 01` (trùng tên hoàn toàn hợp lệ) | — |
| Độ ẩm đất nhận vào | **`30%`** | **`70%`** | `401 Unauthorized` |
| Đánh giá hồ sơ cây | **Thấp hơn ngưỡng** (30% < 45%) | **Cao hơn ngưỡng** (70% > 40%) | `401` |
| Kịch bản mưa/bão mô phỏng có nhãn | **Chỉ chạy trên A:** Mưa (`34 mm/h`) → Xác nhận đọc (ACK) → Bão (`40 mm/h, gió 21 m/s`, `LEVEL_CHANGED`) → Hồi phục (`RECOVERED`) | **Không chạy** → `0` cảnh báo mở và `0` lịch sử cảnh báo bão | `401` |
| Trợ lý AI (kể cả khi tắt LLM) | Chỉ trích số đo `30%`, khu A và cảnh báo của A (`0` dữ liệu B) | Chỉ trích số đo `70%`, khu B (`0` cảnh báo hay số liệu của A) | `401` |

![Dashboard Tài khoản A - Độ ẩm 30%, cảnh báo bão và AI riêng](../../testing/iot-v2/pr32/02_dashboard_tenant_a_30pct_alerts_ai.png)

![Dashboard Tài khoản B - Độ ẩm 70%, 0 cảnh báo từ A và AI riêng](../../testing/iot-v2/pr32/03_dashboard_tenant_b_70pct_isolated.png)

---

## 4. Bảng xử lý lỗi thường gặp

| Mã lỗi / Triệu chứng | Nguyên nhân phổ biến | Cách khắc phục |
| --- | --- | --- |
| `401 Unauthorized` khi thiết bị gửi mẫu | Sai `X-Device-Key`, khóa đã xoay/thu hồi, hoặc sai tài khoản MQTT | Cấp lại/xoay khóa mới ở `/settings` và cập nhật lại biến môi trường thiết bị |
| `403 Forbidden` | Thiết bị đang ở trạng thái **Tạm dừng** (`PAUSED`) hoặc quyền tài khoản bị thu hồi | Bấm nút **Kích hoạt lại** thiết bị trên `/settings` hoặc kiểm tra trạng thái tài khoản |
| `409 Conflict` | Trùng cặp `(boot_id, seq)` nhưng nội dung `metrics` khác mẫu đã lưu | Tạo `boot_id` mới mỗi lần thiết bị khởi động lại; không tái sử dụng `seq` cũ cho mẫu mới |
| `422 Unprocessable Entity` | `measured_at` thiếu múi giờ UTC, chạy nhanh hơn máy chủ > 5 phút, hoặc sai kiểu số/đơn vị | Đồng bộ NTP UTC (`YYYY-MM-DDTHH:MM:SSZ`) và kiểm tra ánh xạ khóa JSON |
| `429 Too Many Requests` | Vượt hạn mức gửi liên tục (`> 2,5 mẫu/giây` mỗi thiết bị hoặc gửi bù quá nhanh) | Dùng lịch đơn điệu 1 Hz, đọc header `Retry-After` và giới hạn tốc độ gửi bù ≤ 2 mẫu/giây |
| `503 Service Unavailable` | PostgreSQL tạm gián đoạn khi ghi bền vững | Giữ nguyên mẫu trong hàng đợi cục bộ và gửi lại cùng `(boot_id, seq)` sau backoff |
| Huy hiệu **Dữ liệu cũ** (`OFFLINE`) dù vừa gửi | Mẫu có `measured_at` cũ hơn 5 phút (ví dụ mẫu lịch sử/gửi bù cũ) | Kiểm tra đồng hồ thiết bị; gửi mẫu có thời gian hiện tại sẽ chuyển ngay sang **Trực tuyến** |

## 5. Bảng phân biệt phạm vi đã kiểm chứng vs chưa kiểm chứng

| Thành phần / Kịch bản | Trạng thái | Phân loại | Bằng chứng |
| --- | --- | --- | --- |
| Python HTTPS-TLS (30s mất mạng, đệm 30 mẫu, gửi bù, reboot, xoay khóa, tạm dừng, cũ vs mới) | **ĐẠT** | Dịch vụ thật + Client Python thật (TLS 1.3 cục bộ) | `docs/testing/iot-v2/pr32/pr32_onboarding_tls_and_demo.json` |
| Python MQTT-TLS (`18883`, 30s mất mạng, đệm 30 mẫu, gửi bù, đối chiếu `/ack`, reboot) | **ĐẠT** | Dịch vụ thật + Client Python thật (MQTT-TLS cục bộ) | `docs/testing/iot-v2/pr32/pr32_onboarding_tls_and_demo.json` |
| Demo 2 tài khoản trùng tên thiết bị (`30%` vs `70%`, bão mô phỏng chỉ trên A, khách `401`, tắt LLM) | **ĐẠT** | Dịch vụ thật + 2 phiên Chrome thật + dữ liệu mô phỏng có nhãn | `docs/testing/iot-v2/pr32/` (JSON + 3 PNG đã che bí mật) |
| **Bo mạch ESP32 phần cứng thật (`T16`)** | **CHƯA KIỂM CHỨNG** | Phần cứng thật (chưa có bo mạch ESP32 tại máy thử) | Giữ `T16` mở theo đúng yêu cầu nghiệm thu |
