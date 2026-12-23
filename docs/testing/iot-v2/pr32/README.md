# PR32 · Bằng chứng kết nối thiết bị (Python HTTPS-TLS / MQTT-TLS), rà soát UX & demo hai tài khoản

Ngày: 23/12/2026 · Môi trường: `agrimind_v2_test` (`13000 / 18000 / 18883`, TLS 1.3 cục bộ qua CA thử `docs/engineering/mosquitto-v2/certs/ca.crt`, `LLM_PROFILE=disabled`).

## 1. Rà soát & tinh chỉnh UX kết nối thiết bị (`MultiTenantOnboardingHub.tsx`)

Không tạo thêm trình thiết lập trùng chức năng; bổ sung hướng dẫn trực tiếp đúng chỗ người mới hay vướng theo `02-ket-noi.md`:
- **Bước 1 (Khu trồng chưa có hồ sơ cây):** Nhắc rõ vẫn nối thiết bị ngay được, phần đánh giá ngưỡng cây trồng sẽ chờ chọn hồ sơ.
- **Bước 2 (Chu kỳ gửi):** Nhắc kiểm tra tần suất lấy mẫu phần cứng (nếu chỉ đo mỗi 10 giây, nhập `10` để tránh báo Chậm/Mất kết nối nhầm).
- **Bước 3 (Giao thức):** Hiện trực tiếp URL HTTPS (`POST .../api/v2/iot/ingest`) hoặc thông số Broker MQTT-TLS (`127.0.0.1:18883`, QoS 1, topic `/telemetry` & `/ack`) trước khi bấm tạo.
- **Bước 4 (Ánh xạ JSON):** Hiển thị đơn vị chuẩn (`%`, `°C`, `mm/h`, `m/s`...) cạnh từng trường đích.
- **Bước 7 (Chờ mẫu đầu):** Hiển thị danh mục kiểm tra nhanh sau 10 giây (nguồn, Wi-Fi/TLS, NTP UTC, địa chỉ máy chủ, khóa/tài khoản, tên khóa JSON).

## 2. Diễn tập Client Python thật (HTTPS-TLS & MQTT-TLS · `pr32_onboarding_tls_and_demo.json`)

| Kịch bản (`pr32_python_device_drill.py` + `test_pr32_onboarding_and_demo.mjs`) | Kết quả thực tế | Đối soát PostgreSQL | Phân loại |
| --- | --- | --- | --- |
| **Python HTTPS-TLS (`TLSv1.3` xác minh `ca.crt`)** | `5` mẫu live + ngắt mạng **`30,02 s`** (đệm `30` mẫu cục bộ) → gửi bù **`30/30`** trong `14,94 s` (`0` mất) + reboot đổi `boot_id` (`202`) + gửi lặp idempotent (`200`) | **`36 / 36`** (`exactPgParity=true`) | Dịch vụ thật + Client Python thật (TLS cục bộ) |
| **Python MQTT-TLS (`127.0.0.1:18883` xác minh `ca.crt`)** | `5` mẫu live nhận `/ack` + ngắt mạng **`30,02 s`** (đệm `30` mẫu cục bộ) → gửi bù **`30/30`** nhận `/ack` trong `15,81 s` (`0` mất) + reboot (`ACCEPTED`) + gửi lặp (`DUPLICATE_IGNORED`) | **`36 / 36`** (`exactPgParity=true`) | Dịch vụ thật + Client Python thật (MQTT-TLS cục bộ) |
| **Xoay khóa / Tạm dừng / Cũ vs Mới** | Khóa cũ → `401`, khóa mới → `202`; Tạm dừng (`PAUSED`) → `403`, mở lại (`ACTIVE`) → `202`; mẫu cũ 15 phút → `isStale=true / OFFLINE`, mẫu mới → `isStale=false / ONLINE` | Đạt 6/6 kiểm tra vòng đời | Dịch vụ thật |
| **Bo mạch ESP32 phần cứng thật (`T16`)** | **CHƯA KIỂM CHỨNG** (thiếu bo mạch phần cứng ESP32 tại máy thử) | — | Phần cứng thật (giữ mở) |

## 3. Demo hai tài khoản trùng tên thiết bị (`"Độ ẩm 01"`) & Ảnh đã che bí mật

- Tài khoản A (`Anh An · Cà chua 45–65%`) nhận **`30%`** (`Thấp hơn ngưỡng`) và chạy riêng kịch bản bão mô phỏng có nhãn `simulation_id` (`RAIN → ACK → STORM [LEVEL_CHANGED] → RECOVERED` + `DRY_SOIL`).
- Tài khoản B (`Chị Bình · Nha đam 20–40%`) đặt cùng tên **`"Độ ẩm 01"`**, nhận **`70%`** (`Cao hơn ngưỡng`), `0` cảnh báo bão từ A.
- Khách chưa đăng nhập nhận `401` trên cả 4 API riêng (`/telemetry/latest`, `/alerts`, `/iot/devices`, `/ai/ask`).
- Khi tắt LLM (`LLM_PROFILE=disabled`), AI của A chỉ dẫn `30%` / `Khu A`, AI của B chỉ dẫn `70%` / `Khu B`, `0` rò rỉ dữ liệu chéo.
- Đã kiểm tra DOM tự động không chứa khóa bí mật trước khi chụp 3 ảnh:
  - [01_onboarding_hub_redacted.png](01_onboarding_hub_redacted.png)
  - [02_dashboard_tenant_a_30pct_alerts_ai.png](02_dashboard_tenant_a_30pct_alerts_ai.png)
  - [03_dashboard_tenant_b_70pct_isolated.png](03_dashboard_tenant_b_70pct_isolated.png)

## 4. Tài liệu hướng dẫn & Lệnh tái chạy

- Hướng dẫn từng bước cho người mới, ESP32 lab và demo 2 tài khoản: [09-huong-dan-thuc-hanh-va-demo.md](../../../engineering/iot-da-nguoi-dung/09-huong-dan-thuc-hanh-va-demo.md).
- Lệnh chạy lại:
  ```powershell
  node Smurf/tools/iot-v2-test/test_pr32_onboarding_and_demo.mjs
  ```
- **Quay lui:** Chỉ bổ sung dòng gợi ý trên UI `/settings`, script diễn tập và tài liệu; quay lui bằng `git revert <merge-commit-pr32>` và build lại `web-frontend-v2`.
