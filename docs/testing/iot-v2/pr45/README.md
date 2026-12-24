# PR45 · P1 · Đo lại trải nghiệm thực tế (Tải 1 Hz, nhiều trình duyệt Chrome thật và hỏi AI đồng thời)

- **Branch:** `feat/pr45-real-ux-load-benchmark` (merge `--no-ff` vào `main` cục bộ)
- **Môi trường đo thực tế (1 máy chủ đơn dùng chung):** Laptop Windows (`i7-13620H`, `15.71 GiB` RAM, ổ `C:` còn `10.68–11.55 GB` trống), 8 container Docker `agrimind_v2_test`, bộ phát tải Node.js và trình duyệt Chromium headless chạy **trên cùng một máy** (không có máy tạo tải rời thứ hai).
- **Quy tắc thực hiện:** Giữ nguyên toàn bộ ngưỡng ma trận gốc [`04-nghiem-thu.md`](../../../engineering/iot-da-nguoi-dung/04-nghiem-thu.md) (`schedLag p95 ≤ 250 ms`, `serverPersist p95 ≤ 500 ms`, `ws/DOM p95 ≤ 2.000 ms`, `p99 ≤ 5.000 ms`, `0` rò chéo tenant); mỗi lượt chỉ đổi đúng **một** yếu tố; không dùng lượt 0 trình duyệt để kết luận về giao diện; không bật tự động xóa (`autoPurgeEnabled=false`); dừng mở rộng theo giới hạn tài nguyên.

## 1. Bảng bàn giao cuối (Tổng hợp toàn bộ lượt đã đo và phần chưa chạy)

| Lượt / Hạng mục | Thiết bị (1 Hz) | Trình duyệt thật | Thời gian | Chế độ AI / Ollama | Mẫu lưu PG / Kỳ vọng | `p95` trễ lịch / lưu A-B | `p95` outbox DB / Process (cùng ID) | `p95 / p99` WS A-B | `p95 / p99` DOM thật (xấu nhất) | Kết quả cổng ma trận gốc & Giới hạn thực tế | Bằng chứng |
| --- | ---: | ---: | ---: | --- | ---: | --- | --- | --- | --- | --- | --- |
| **Run 01** (burst) | 100 | 0 *(không kết luận UI)* | 120s | Tắt (`disabled`) · Ollama tắt | **12.000 / 12.000** (A 9.600, B 2.400) | 15 ms · 115 / 125 ms | 112.91 / 135 ms (2.000 hàng) | 140-125 / 205-195 ms | Chưa đo (`0` Chrome) | **ĐẠT** (`exit=0`, audit 3 bảng `exit=0`), `0` rò tenant; VM `86.3%`, C: `11.55 GB`, DB `719 MB`, WAL `755 MB`, RP `160 MB` | [`run_01`](run_01_100dev_120s_0b_burst.json) · [`audit_01`](audit_run_01_burst.json) |
| **Run 02** (staggered) | 100 | 0 *(không kết luận UI)* | 120s | Tắt (`disabled`) · Ollama tắt | **12.000 / 12.000** (A 9.600, B 2.400) | 9 ms · 22 / 18 ms | 172.09 / 186 ms (2.000 hàng) | 175-175 / 270-235 ms | Chưa đo (`0` Chrome) | **ĐẠT** (`exit=0`, audit 3 bảng `exit=0`), lưu nhanh hơn burst 5–7×; VM `87.0%`, C: `11.30 GB`, DB `844 MB`, WAL `1.07 GB`, RP `169 MB` | [`run_02`](run_02_100dev_120s_0b_staggered.json) · [`audit_02`](audit_run_02_staggered.json) |
| **Run 03** (4 Chrome) | 100 | **4** (2 liên tục + 2 ngắt/nối mạng) | 120s | Tắt (`disabled`) · Ollama tắt | **12.000 / 12.000** (A 9.600, B 2.400) | 13 ms · 19 / 16 ms | 164.14 / 170 ms | 180-180 / 285-225 ms | **1.146 / 1.525 ms** (`0` mất DOM, gộp hợp lệ `2–34` mẫu) | **ĐẠT TOÀN BỘ MA TRẬN** (`exit=0`, audit 3 bảng `exit=0`), 2/2 phiên ngắt 6s phục hồi trong `503–1.004 ms`; Chrome `1.352 MB`, VM `88.7%`, C: `10.96 GB` | [`run_03`](run_03_100dev_120s_4b_staggered.json) · [`audit_03`](audit_run_03_4b.json) |
| **Run 04** (10 Chrome) | 100 | **10** (8 liên tục + 2 ngắt/nối mạng) | 120s | Tắt (`disabled`) · Ollama tắt | **12.000 / 12.000** (A 9.600, B 2.400) | 21 ms · 16 / 17 ms | 162.97 / 168 ms | 200-215 / 305-340 ms | **1.175 / 5.129 ms** (4–5 mẫu DOM thiếu/phiên, 1–2 timeout) | **TRƯỢT CỔNG UI (`exit=1`)** dù backend/PG/WS đạt 100% (`audit_04 exit=0`, phục hồi ngắt mạng `494–733 ms`): 10 Chrome chiếm `2.576 MB` trên máy đơn làm 2 phiên DOM p99 vượt 5.000 ms (`5.129 ms`, `5.050 ms`) | [`run_04`](run_04_100dev_120s_10b_staggered.json) · [`audit_04`](audit_run_04_10b.json) |
| **Run 05A** (IoT 1 Hz + 2 Chrome + AI tắt) | 10 (2 chủ cùng tên `Khu A`) | **2** (A & B) | 26s | Tắt (`disabled`) · Ollama tắt | **260 / 260** (`0` lỗi) | 64 ms · 13 ms | 156.61 / 160 ms (260 hàng) | — | **625–1.050 / 791–1.054 ms** (24 & 21 tick liên tục) | **ĐẠT (`exit=0`)** · `0` lượt gọi AI từ 1 Hz, `4/4` câu AI đúng (`27–37 ms`), `0` rò chéo; VM `84.1%`, C: `10.98 GB` | [`run_05a`](run_05a_concurrent_iot_2b_ai_llm_off.json) |
| **Run 05B** (IoT 1 Hz + 2 Chrome + Ollama thật) | 10 (2 chủ cùng tên `Khu A`) | **2** (A & B) | 210s | **Ollama thật `qwen2.5:7b`** (sau đó khôi phục tắt) | **2.100 / 2.100** (`0` lỗi) | 26 ms · 54 ms | 183.21 / 196 ms (2.000 hàng) | — | **990–650 / 1.050–925 ms** (201 & 199 tick liên tục khi chờ LLM) | **ĐẠT (`exit=0`)** · `0` lượt gọi LLM từ 2.100 bản tin 1 Hz, Dashboard không đứng hình khi chờ LLM, `4/4` câu cuối đúng (`1/4 = 25%` LLM trực tiếp `62.1s`, `3/4` fallback `76–91s`, `timeToSnapshot 269–355 ms`), `0` rò chéo; VM chạm **`95.7% → 98.3%`** | [`run_05b`](run_05b_concurrent_iot_2b_ai_ollama.json) |
| **50 Chrome × 30 phút** | 100 | 50 | 30 phút | — | **CHƯA CHẠY** | — | — | — | — | **CHƯA CHẠY (dừng do giới hạn tài nguyên máy đơn):** 10 Chrome đã chạm `2.576 MB` RAM và DOM p99 `5.129 ms`; cần tách máy tạo tải/trình duyệt rời | — |
| **50 Chrome × 8 giờ** | 100 | 50 | 8 giờ | — | **CHƯA CHẠY** | — | — | — | — | **CHƯA CHẠY (dừng do giới hạn đĩa):** dự phóng DB 8 giờ là **`61.09 GB`** (`130.3 MB/phút`) trong khi ổ `C:` máy thử chỉ còn **`10.68–11.01 GB`** trống | — |
| **ESP32 phần cứng thật (T16)** | Phần cứng thật | — | — | — | **CHƯA KIỂM CHỨNG** | — | — | — | — | **CHƯA KIỂM CHỨNG:** không có bo mạch ESP32/cảm biến vật lý trong môi trường thử | — |
| **TLS tên miền công khai (CA thật)** | — | — | — | — | **CHƯA KIỂM CHỨNG** | — | — | — | — | **CHƯA KIỂM CHỨNG:** môi trường thử chạy nội bộ (`http://127.0.0.1:18000`, `ws://127.0.0.1:18000/ws`, MQTT TLS chứng chỉ thử nội bộ) | — |

## 2. Chi tiết quan sát DOM thật (gộp hợp lệ vs mất mẫu vs ngắt/nối mạng)

### Lượt 3 (`100 thiết bị × 120s × 4 Chrome độc lập` — ĐẠT)
- **Phiên liên tục #2 (Tenant A):** `86` mẫu quan sát trực tiếp trên DOM (`71.67%`) + `34` mẫu chứng minh gộp khung hình hợp lệ (`provenCoalesced`) = `120/120`, `0` mẫu mất, `p95 = 1.146 ms`, `p99 = 1.146 ms`.
- **Phiên liên tục #3 (Tenant B):** `118` mẫu trực tiếp (`98.33%`) + `2` mẫu gộp hợp lệ = `120/120`, `0` mẫu mất, `p95 = 520 ms`, `p99 = 1.525 ms`.
- **Phiên ngắt mạng #0 (Tenant A, offline `sec=42→48`):** `114` trực tiếp + `6` gộp hợp lệ, phục hồi `data-event-id` mới trong **`1.004 ms`** sau khi nối lại (`caughtUpAfterReconnect = true`).
- **Phiên ngắt mạng #1 (Tenant B, offline `sec=42→48`):** `115` trực tiếp + `5` gộp hợp lệ, phục hồi trong **`503 ms`** (`caughtUpAfterReconnect = true`).

### Lượt 4 (`100 thiết bị × 120s × 10 Chrome độc lập` — TRƯỢT CỔNG UI MÁY ĐƠN)
- **Phía máy chủ + PG + WS:** vẫn hoàn toàn ổn định (`12.000/12.000`, `srvPersist p95 = 16/17 ms`, `outboxDbMarkLag p95 = 162.97 ms` vs `outboxProcessAckLag p95 = 168 ms`, `ws p95 = 200/215 ms`, `audit_04 exit=0`).
- **Phía 10 trình duyệt Chrome dùng chung CPU/RAM laptop (`2.576 MB`):**
  - 2/2 phiên ngắt mạng vẫn phục hồi trong `494–733 ms`.
  - Tuy nhiên 2/8 phiên liên tục vượt `p99 ≤ 5.000 ms` (`#4: 5.129 ms`, `#6: 5.050 ms`) và mỗi phiên còn `4–5` mẫu `UNEXPLAINED_MISSING` (`1–2` `TIMED_OUT` > 5 giây) do cạnh tranh CPU/RAM trên 1 máy đơn. Cổng ma trận giữ nguyên ngưỡng và trả `exit=1` đúng quy định.

## 3. Đối chiếu hỏi AI đồng thời khi cảm biến phát 1 Hz (Run 05A vs Run 05B)

- **Chứng minh không gọi LLM cho từng bản tin 1 Hz:** Trong cửa sổ 8 giây chỉ phát cảm biến 1 Hz (0 câu hỏi AI), số lượt gọi `/api/v2/rag/ask` trên `agent-core-v2` tăng đúng **`0`**. Trong toàn bộ Run 05B với **2.100 bản tin 1 Hz**, tổng yêu cầu `/api/v2/rag/ask` chỉ đúng `8` (tương ứng 4 câu hỏi hai pha `fastOnly + explain`) và `llmAttemptedCount = 4` (tỷ lệ 1:1 với số câu hỏi người dùng).
- **Dashboard liên tục cập nhật trong lúc chờ Ollama:** Cả hai trình duyệt Chrome (Tenant A và Tenant B, cùng tên `Vườn Demo / Khu A / Độ ẩm 01`) tiếp tục nhận đủ `201` và `199` tick 1 Hz với `p95 DOM = 990 ms` (A) và `650 ms` (B) ngay cả khi hai yêu cầu Ollama chạy song song mất `62–91 giây` và bộ nhớ ảo máy chủ lên tới `98.3%`.
- **Khôi phục sau thử Ollama:** Stack Docker đã được khôi phục về `LLM_PROFILE=disabled`, tiến trình Ollama tạm đã tắt (`OLLAMA_PROCS=0`), `/api/v2/health` trả `OK` (`postgres=READY`, `kafka.consumer=true`, `kafka.producer=true`).

## 4. Thay đổi mã nguồn trong PR45

- [`Smurf/tools/iot-v2-test/run_multi_browser_soak.mjs`](../../../Smurf/tools/iot-v2-test/run_multi_browser_soak.mjs): bổ sung cờ `DISPATCH_MODE` (`burst` | `staggered`), `POST_RUN_ONLY_RECONCILE=1`, ngưỡng an toàn `MAX_VM_PCT`, theo dõi trạng thái tiến trình `ollama`, `docker system df` và `serverOutboxDbMarkLag` / `serverOutboxProcessAckLag` — giữ nguyên 100% cổng nghiệm thu `evaluateMultiBrowserSoakAcceptance`.
- [`Smurf/tools/iot-v2-test/test_pr45_concurrent_iot_browser_ai.mjs`](../../../Smurf/tools/iot-v2-test/test_pr45_concurrent_iot_browser_ai.mjs): bài kiểm thử hợp nhất 10 thiết bị 1 Hz + 2 tài khoản cùng tên `Khu A` + 2 Chrome thật + hỏi AI đồng thời (hỗ trợ cả `llm_off` và `live_ollama` trong cùng điều kiện).

## 5. Cách quay lui (Rollback)

```powershell
git revert -m 1 <PR45_MERGE_COMMIT>
```
