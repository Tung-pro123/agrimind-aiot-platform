# PR49 · P1 · Truy nguyên 10 phiên bị thiếu cập nhật (GS15)

- **Nhánh / Mốc trước sửa:** `main` tại `8e68d74` (sau PR46–PR48), đối chứng trực tiếp với báo cáo PR45 `run_04_100dev_120s_10b_staggered.json` (`43 unexplainedMissing`, `7 timedOut`, 2 phiên liên tục `p99 = 5.129 / 5.050 ms`).
- **Môi trường thử:** Docker stack `agrimind_v2_test` (`docs/engineering/compose.v2-test.yaml`, `LLM_PROFILE=disabled`, `OLLAMA_PROCS=0`, `autoPurgeEnabled=false`, HTTP/WS loopback `NOT_TLS`), 1 máy laptop Windows duy nhất (`15,71 GB` RAM vật lý; không có máy thứ hai tách Chrome và bộ tạo tải).
- **Nguyên tắc:** Giữ nguyên toàn bộ ngưỡng gốc trong `docs/engineering/iot-da-nguoi-dung/04-nghiem-thu.md` (`scheduleLag p95 <= 250 ms`, `serverPersist p95 <= 500 ms`, `ws/DOM p95 <= 2.000 ms`, `p99 <= 5.000 ms`, `0` thiếu chưa giải thích, `0` quá hạn phiên liên tục, `0` rò rỉ khác chủ). Không xóa dữ liệu cũ, không chỉnh cấu hình OS/PostgreSQL cố định, không sửa báo cáo cũ `pr28..pr45`.

---

## 1. Dấu vết 6 chặng theo từng `seq` & nguyên nhân đã chứng minh

Đã bổ sung ghi dấu vết 6 chặng theo từng `seq` (`emitterSentAtMs -> serverReceivedAtMs/serverProcessingMs -> wsServerEmittedAtMs -> browserWsReceivedAtMs -> reactFlushAtMs -> domObservedAtNodeMs`) kèm bộ đếm `wsStats` phía máy chủ (`events.gateway.ts`) và bộ ghi chỉ bật khi kiểm thử (`window.__agrimindTraceDeviceId`) trong `useWebSocket.ts`, `MultiTenantDashboard.tsx`, `load_reconciler_lib.mjs` và `run_multi_browser_soak.mjs`.

### 1.1. Nguyên nhân gốc #1 (ĐÃ CHỨNG MINH 100%) — Rò rỉ chặn mạng CDP `Network.emulateNetworkConditions` trong cùng tiến trình Chrome gây ra `timedOut` và `p99 > 5.000 ms`

Thực nghiệm đối chứng 3 chiều (`trace_01` → `diag_a` → `diag_b`) chứng minh:

1. **Tái hiện nguyên trạng (`trace_01_repro_100dev_120s_10b.json`, `bootId = soak-mb-my2xdq5g`, 10 phiên trong 1 tiến trình Chrome, 2 phiên ngắt mạng `s#0, s#1` ở giây 42–48):**
   - Phía máy chủ và React **KHÔNG nghẽn**: `wsStats.resyncRequiredSent = 0`, `maxClientBufferedBytes = 0`, `eventLoopDelayMs p99 = 22,32 ms`, `dbToWsEmit p95 = 175 ms`, Node WS `wsEndToEndA p95 = 200 ms`, React `intervalStats.maxGapMs = 1.011–1.017 ms` (`slowTicks = []`), `reactFlushToDom max = 47 ms`.
   - Tuy nhiên chặng **`wsEmitToBrowserWs`** trên **CẢ 10 PHIÊN** (kể cả 8 phiên liên tục `#2..#9` chưa từng ngắt mạng!) đồng loạt đứng **`4.357–5.577 ms`** tại **đúng các mili-giây `sec=42..48`** (`1798199279387 → 1798199284924`) khi `s#0` và `s#1` gọi `Network.emulateNetworkConditions({ offline: true })`:
     - `s#2 (A, cont)`: `seq=43` `wsEmitToBrowserWs = 5.345 ms`, `seq=44` `5.115 ms` → `DOM p99 = 5.744 ms`, `timedOut = 2`.
     - `s#4 (A, cont)`: `seq=43` `wsEmitToBrowserWs = 5.356 ms`, `seq=44` `5.118 ms` → `DOM p99 = 5.844 ms`, `timedOut = 2`.
     - `s#6 (A, cont)`: `seq=44` `wsEmitToBrowserWs = 5.130 ms`, `seq=45` `5.073 ms` → `DOM p99 = 5.323 ms`, `timedOut = 2`.
     - `s#8 (A, cont)`: `seq=43` `wsEmitToBrowserWs = 5.389 ms`, `seq=44` `5.117 ms` → `DOM p99 = 5.960 ms`, `timedOut = 2`.
     - Các phiên liên tục chủ B (`#3, #5, #7, #9`) cũng bị treo `wsEmitToBrowserWs = 4.357–4.379 ms` tại đúng `sec=42..48` (chỉ vì có ít thiết bị hơn — 20 so với 80 — nên vừa kịp xả trước mốc 5.000 ms).
2. **Đối chứng A (`diag_a_30s_10b_nodisc.json`, `bootId = soak-mb-my2xjo9b`, 10 phiên trong 1 tiến trình Chrome, `DISCONNECT_TEST_COUNT=0`):**
   - **PASS 100% (`exit=0`)**, `3.000/3.000` mẫu khớp 3 bảng, `0` thiếu, `0` quá hạn, `continuousWorstP95DomMs = 1.475 ms`, `continuousWorstP99DomMs = 1.477 ms`.
3. **Đối chứng A/B tách tiến trình Chrome (`diag_b_30s_10b_2chrome.json`, `bootId = soak-mb-my2xmpws`, 2 tiến trình Chrome: Tiến trình 1 chứa `#0..#4` gồm 2 phiên ngắt mạng `#0,#1`; Tiến trình 2 chứa `#5..#9` hoàn toàn liên tục):**
   - Các phiên liên tục dùng chung Tiến trình 1 với `#0,#1` (`#2, #3, #4`): **`wsEmitToBrowserWs max = 3.750–3.842 ms`** (bị lan ảnh hưởng chặn mạng).
   - Các phiên liên tục nằm ở Tiến trình 2 độc lập (`#5, #6, #7, #8, #9`): **`wsEmitToBrowserWs max = 281–1.164 ms`** (**KHÔNG hề bị ảnh hưởng!**).

### 1.2. Nguyên nhân gốc #2 (ĐÃ CHỨNG MINH) — Lỗi ứng dụng và trình chạy gây `unexplainedMissing` và tuổi hiển thị `25,5 giây`

Dấu vết chi tiết trong `diag_b` và mã nguồn chỉ rõ 4 lỗi cụ thể:
1. **Lỗi ứng dụng (`MultiTenantDashboard.tsx`):** Khi gói đo đến lệch thứ tự (`shouldReplacePending === false` hoặc `acceptIncoming === false` — gói cũ hơn đến sau gói mới hơn đã nằm trong hàng chờ/DOM) hoặc khi `loadSnapshot()` nhảy lên `eventId` mới hơn, giao diện giữ đúng tính đơn điệu không lùi mẫu nhưng **không ghi cạnh `olderEventId->newerEventId` vào `data-coalesced-ids`** (`rejectedAtPendingBy` có `keptSeq`, nhưng `coalescedEdgeOut: null`), và cắt đuôi ở `.slice(-12)` dễ làm đứt chuỗi gộp khi dồn burst.
2. **Lỗi trình chạy (`run_multi_browser_soak.mjs`):** `drain()` dùng `window.__soakObs.splice(0, 2000)` phá hủy bộ đệm quan sát trước khi Node xác nhận nhận phản hồi CDP — khi một lời gọi CDP quá hạn (như ở `diag_b`), toàn bộ `seq` đã cắt ra bị mất vĩnh viễn dù `reactFlushAccepted = true` đã vẽ lên DOM.
3. **Lỗi trình chạy (`run_multi_browser_soak.mjs`):** Chưa đợi WebSocket nhận `SUBSCRIBED` trước `sec=0`, `await setOffline()` nằm chặn thẳng trong vòng lặp phát 1 Hz (gây `scheduleLag = 11.750 ms` và burst `HTTP_429` trong `diag_b`), và `drainLoop` tiếp tục ghi `newestValueAgePerSecMs` thêm ~25 giây trong lúc chờ đối soát SQL sau khi tải đã dừng (tạo đỉnh giả `25.500 ms`).

### 1.3. Nguyên nhân gốc #3 (ĐÃ CHỨNG MINH) — Trần tài nguyên bộ nhớ ảo trên 1 máy laptop duy nhất ở mức 10 phiên Chrome (`~3,0 GB` Chrome RAM)

Sau khi sửa triệt để Nguyên nhân #1 và #2 (tách tiến trình Chrome riêng cho các phiên ngắt mạng, đọc con trỏ không phá hủy, ghi đủ chuỗi gộp `older->newer`, dừng `drainLoop` ngay sau cửa sổ ổn định 2,5 giây):
- **Toàn bộ lỗi thiếu và quá hạn trên các phiên liên tục đã biến mất hoàn toàn (`0 unexplainedMissing` trên 18/18 phiên ở `run_01`, `run_01b`, `run_02`; `0 timedOut` trên 10/10 phiên liên tục; `p95 <= 1.825 ms`, `p99 <= 3.699 ms`).**
- Tuy nhiên ở lượt **100 thiết bị × 120 giây × 10 phiên Chrome (`run_02`)** trên **1 máy laptop duy nhất** (`15,71 GB` RAM đang chạy đồng thời Docker Desktop/WSL2 + PostgreSQL + Redpanda + trình duyệt/IDE nền), 10 phiên Chrome tiêu thụ **`3.004,1 MB`** đẩy bộ nhớ ảo Windows lên **`97,9%`** (`pagefile.sys` phình lên `18,37 GB`, kéo ổ `C:` xuống `6,43 GB`). Điều này gây nghẽn máy phát Node cục bộ (`scheduleLag p95 = 1.800 ms`, `158` lỗi socket `NET_UND_ERR_SOCKET` nên chỉ gửi thành công `11.842/12.000` mẫu — trong đó `11.842/11.842` khớp tuyệt đối 3 bảng PostgreSQL — và làm lệnh CDP `setOffline` quá hạn 20 giây ở `s#0, s#1`).

---

## 2. Bảng tổng hợp các lượt đo 100 thiết bị × 1 Hz × 120 giây (phát rải đều)

| Lượt / Tệp | `boot_id` | Phiên Chrome (Tiến trình) | Khớp 3 bảng PG | `schedLag p95` | `srvPersistA p95` | `wsA p95` | DOM liên tục `p95 / p99` | Thiếu (`missing`) | Quá hạn liên tục | VM cuối / Chrome MB / Ổ C | Kết quả cổng gốc |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `trace_01_repro` (trước sửa) | `soak-mb-my2xdq5g` | 10 (1 proc, 2 disc) | 12.000 / 12.000 | 42 ms | 26 ms | 200 ms | 2.975 / 5.960 ms | 0 | 8 | 91,7% / 2.449 MB / 16,86 GB | **FAIL** (lỗi rò CDP) |
| `diag_a` (30s, 0 disc) | `soak-mb-my2xjo9b` | 10 (1 proc, 0 disc) | 3.000 / 3.000 | 220 ms | 15 ms | 210 ms | 1.475 / 1.477 ms | 0 | 0 | 90,9% / 2.686 MB / 16,79 GB | **PASS** |
| `run_01` (4 phiên, sau sửa) | `soak-mb-my2xuutl` | 4 (2 proc: 2 disc + 2 cont) | **12.000 / 12.000** (`audit` PASS) | 130 ms | **505 ms** (>500) | 570 ms | **1.050 / 1.600 ms** | **0** | **0** | 96,0% / 1.370 MB / 16,59 GB | **FAIL** (DB checkpoint +5 ms) |
| `run_01b` (4 phiên, sau sửa) | `soak-mb-my2xzlnh` | 4 (2 proc: 2 disc + 2 cont) | **12.000 / 12.000** (`audit` PASS) | **285 ms** (>250) | 370 ms | 540 ms | **1.175 / 1.425 ms** | **0** | **0** | 97,7% / 1.264 MB / **6,72 GB** | **FAIL** (ổ C < 8 GB do pagefile) |
| `run_02` (10 phiên, sau sửa) | `soak-mb-my2y5fh8` | 10 (2 proc: 2 disc + 8 cont) | 11.842 / 12.000 (`0` lệch DB, `158` lỗi socket) | **1.800 ms** (>250) | 150 ms | **3.650 ms** (>2000) | **1.825 / 3.699 ms** | **0** | **0** | **97,9%** / 3.004 MB / 6,43 GB | **FAIL** (trần VM 1 máy) |

### 2.1. Bảng đối chiếu từng phiên — `run_01` (4 phiên, `12.000/12.000` khớp 3 bảng PG)

| Phiên | Chủ | Vai trò | Nhận (`accepted`) | Trực tiếp DOM | Gộp có chứng cứ | Quá hạn | Thiếu | DOM `p95` | DOM `p99` | Phục hồi ngắt mạng |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `#0` | A | Ngắt/nối | 120 | 110 (91,67%) | 10 | 0 | 0 | 860 ms | 870 ms | Đạt (`finalSeq=119`) |
| `#1` | B | Ngắt/nối | 120 | 111 (92,50%) | 9 | 0 | 0 | 855 ms | 1.475 ms | Đạt (`finalSeq=119`) |
| `#2` | A | Liên tục | 120 | 116 (96,67%) | 4 | 0 | 0 | 755 ms | 1.600 ms | N/A |
| `#3` | B | Liên tục | 120 | 106 (88,33%) | 14 | 0 | 0 | 1.050 ms | 1.383 ms | N/A |

### 2.2. Bảng đối chiếu từng phiên — `run_02` (10 phiên, `11.842/12.000` gửi thành công & khớp 3 bảng PG)

| Phiên | Chủ | Vai trò | Nhận (`accepted`) | Trực tiếp DOM | Gộp có chứng cứ | Quá hạn | Thiếu | DOM `p95` | DOM `p99` | Ghi chú |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `#0` | A | Ngắt/nối | 117 | 65 | 51 | 1 | 0 | 1.350 ms | 6.314 ms | CDP timeout 20s do VM 97,9% (`finalSeq=119`) |
| `#1` | B | Ngắt/nối | 117 | 66 | 51 | 0 | 0 | 1.275 ms | 1.402 ms | CDP timeout 20s do VM 97,9% (`finalSeq=119`) |
| `#2` | A | Liên tục | 119 | 80 (67,23%) | 39 | 0 | 0 | 1.650 ms | 3.151 ms | **Đạt toàn bộ ngưỡng DOM** |
| `#3` | B | Liên tục | 116 | 74 (63,79%) | 42 | 0 | 0 | 1.400 ms | 1.580 ms | **Đạt toàn bộ ngưỡng DOM** |
| `#4` | A | Liên tục | 119 | 79 (66,39%) | 40 | 0 | 0 | 1.475 ms | 3.699 ms | **Đạt toàn bộ ngưỡng DOM** |
| `#5` | B | Liên tục | 115 | 71 (61,74%) | 44 | 0 | 0 | 1.275 ms | 1.316 ms | **Đạt toàn bộ ngưỡng DOM** |
| `#6` | A | Liên tục | 119 | 81 (68,07%) | 38 | 0 | 0 | 1.675 ms | 3.061 ms | **Đạt toàn bộ ngưỡng DOM** |
| `#7` | B | Liên tục | 116 | 70 (60,34%) | 46 | 0 | 0 | 1.275 ms | 1.354 ms | **Đạt toàn bộ ngưỡng DOM** |
| `#8` | A | Liên tục | 119 | 82 (68,91%) | 37 | 0 | 0 | 1.825 ms | 3.247 ms | **Đạt toàn bộ ngưỡng DOM** |
| `#9` | B | Liên tục | 117 | 73 (62,39%) | 44 | 0 | 0 | 1.500 ms | 1.676 ms | **Đạt toàn bộ ngưỡng DOM** |

---

## 3. Thang tăng tải đồng thời IoT 1 Hz + 2 tiến trình Chrome độc lập + chờ AI 5,5 giây (không suy rộng)

Tất cả lượt dùng chế độ chờ chặt PR48 (`CHROME_TOPOLOGY=two_independent_processes`, `PR48_SIMULATE_WAIT_MS=5500`, `LLM_PROFILE=disabled`, đối chiếu giờ từ sổ phát độc lập, kiểm tra bộ đếm lớp LLM `pureTelemetryLlmLayerDelta=0`, đối soát 3 bảng PostgreSQL bằng `audit_boot_reconciliation.mjs --strict`):

| Quy mô | Tệp bằng chứng | Khớp 3 bảng PG | `webUiMs` (A / B) | Cửa sổ chờ A (`ticks / maxGap / miss`) | Cửa sổ chờ B (`ticks / maxGap / miss`) | Bộ đếm gọi AI (`pure / total / llmLayer`) | Kết quả |
| --- | --- | ---: | --- | --- | --- | --- | --- |
| 10 thiết bị (PR48) | `../pr48/run_02_simulated_wait_5s_two_chrome_procs.json` | 300 / 300 | 6.292 / 6.302 ms | `CONTINUOUS_VERIFIED` (`6 / 1.006 ms / 0`) | `CONTINUOUS_VERIFIED` (`6 / 1.010 ms / 0`) | `0 / 6 / 0` | **PASS** |
| **20 thiết bị (Run 03)** | `run_03_20dev_2b_ai_simulated_wait_5s.json` + `audit_run_03_20dev.json` | **600 / 600** (PASS) | 6.187 / 6.184 ms | `CONTINUOUS_VERIFIED` (`6 / 1.011 ms / 0`) | `CONTINUOUS_VERIFIED` (`6 / 1.004 ms / 0`) | `0 / 6 / 0` | **PASS** |
| **40 thiết bị (Run 04)** | `run_04_40dev_2b_ai_simulated_wait_5s.json` + `audit_run_04_40dev.json` | **1.200 / 1.200** (PASS) | 5.809 / 5.808 ms | `CONTINUOUS_VERIFIED` (`6 / 1.003 ms / 0`) | `CONTINUOUS_VERIFIED` (`6 / 1.005 ms / 0`) | `0 / 6 / 0` | **PASS** |
| **100 thiết bị (Run 05)** | `run_05_100dev_2b_ai_simulated_wait_5s.json` + `audit_run_05_100dev.json` | **3.800 / 3.800** (PASS) | 7.224 / 7.177 ms | `FROZEN_OR_DEGRADED` (`4<5 / 2.532 ms / 0`, `1` gộp) | `CONTINUOUS_VERIFIED` (`5 / 2.010 ms / 0`, `1` gộp) | `0 / 6 / 0` | **FAIL** (`waitWinA: 4<5`) |

---

## 4. Phần chưa đạt & phần chưa kiểm chứng (ghi trung thực)

- **Chưa đạt trên 1 máy laptop hiện tại:**
  - `100 thiết bị × 10 phiên Chrome × 120 giây`: toàn bộ 8 phiên liên tục đã đạt DOM (`0` thiếu, `0` quá hạn, `p95 ≤ 1.825 ms`, `p99 ≤ 3.699 ms`), nhưng toàn lượt **CHƯA ĐẠT** do bộ nhớ ảo máy chủ cục bộ chạm **`97,9%`** gây `scheduleLag = 1.800 ms`, `158` lỗi socket client và timeout CDP ở 2 phiên ngắt mạng. Cần máy thứ hai tách Chrome và bộ tạo tải để nghiệm thu mốc 10–50 phiên.
  - `100 thiết bị × 2 Chrome × chờ AI 5,5 giây (Run 05)`: PostgreSQL khớp 3.800/3.800 và `0` mẫu thiếu, nhưng `waitWinA` chỉ đạt `4` tick trực tiếp (`< 5`) do phát dồn 100 thiết bị đồng loạt trên máy đang ở 89% VM.
- **Chưa kiểm chứng (cần hạ tầng/phần cứng riêng):**
  - Chạy đồng thời `20–100 thiết bị` cùng Ollama `qwen2.5:7b` cục bộ (tạm dừng an toàn vì máy chỉ còn `3,96 GB` VM trống và `6,46 GB` ổ C, không đủ chứa thêm ~5,2 GB mô hình LLM mà không kích hoạt giới hạn an toàn đĩa/RAM).
  - Mốc **50 phiên Chrome**, chạy dài **30 phút**, **8 giờ**, **máy thứ hai tách tải**, **thiết bị vật lý ESP32** (T16) và **HTTPS/WSS TLS công khai**.

---

## 5. Cấu hình demo có thể lặp lại đáng tin cậy trên máy hiện tại

- **Cấu hình khuyến nghị:** `10–40 thiết bị` × `1 Hz`, `2` tiến trình Chrome độc lập (2 tài khoản tách biệt A & B), `LLM_PROFILE=disabled` (trả lời trực tiếp có bảng bằng chứng xác thực theo từng đầu dò của PR46 trong ~25–35 ms; hoặc mở riêng Ollama `qwen2.5:7b` cho kịch bản hỏi đáp 1–2 phiên ít thiết bị như PR47 `8/8 PASS`).
- **Lệnh kiểm chứng lặp lại:**
  ```powershell
  $env:PR45_DEVICES_PER_TENANT="20"; $env:PR45_AI_MODE="simulated_wait_5s"; $env:CHROME_TOPOLOGY="two_independent_processes"; $env:PR48_SIMULATE_WAIT_MS="5500"; $env:PR45_OUT_FILE="docs/testing/iot-v2/pr49/run_04_40dev_2b_ai_simulated_wait_5s.json"; node Smurf/tools/iot-v2-test/test_pr45_concurrent_iot_browser_ai.mjs
  ```

## 6. Thay đổi mã nguồn & cách quay lui

- **Tệp đã sửa:**
  - `Smurf/services/web-backend/src/modules/websocket/events.gateway.ts` & `Smurf/services/web-backend/src/modules/v2/v2.controller.ts` (bổ sung bộ đếm `wsStats` trong `/api/v2/metrics`).
  - `Smurf/services/web-frontend/src/app/hooks/useWebSocket.ts` & `Smurf/services/web-frontend/src/app/components/MultiTenantDashboard.tsx` (ghi dấu vết 6 chặng chỉ bật khi kiểm thử + bảo toàn cạnh gộp `older->newer` khi gói lệch thứ tự/snapshot cập nhật, tăng giới hạn đuôi `recentCoalesced` lên 30).
  - `Smurf/tools/iot-v2-test/load_reconciler_lib.mjs` & `Smurf/tools/iot-v2-test/run_multi_browser_soak.mjs` (tổng hợp 6 chặng, tách tiến trình Chrome riêng cho phiên ngắt mạng, đọc con trỏ không phá hủy, đợi WS `SUBSCRIBED`, ngắt/nối mạng bất đồng bộ không chặn máy phát 1 Hz, dừng đếm tuổi mẫu trước khi chạy đối soát SQL).
- **Quay lui:** `git revert -m 1 <merge_commit_pr49>` rồi build lại `web-backend-v2` và `web-frontend-v2` trên `docs/engineering/compose.v2-test.yaml`. Không có thay đổi schema DB hay xóa dữ liệu.
