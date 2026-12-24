# PR41 · Tìm nguyên nhân tải 100 thiết bị chưa đạt & Đối soát chỉ đọc theo `boot_id` (GS09)

- **Nhánh triển khai**: `feat/pr41-load-bottleneck-diagnosis` (tách từ sau PR40 `a3d9331`)
- **Nguyên tắc**: Giữ nguyên toàn bộ 3 báo cáo PR36 và bộ tiêu chí PR35 / ma trận gốc (`04-nghiem-thu.md`); **không** bật tự động xóa dữ liệu (`auto-purge = OFF`); **không** tự thay cấu hình PostgreSQL hay Windows OS theo suy đoán; chỉ bổ sung đo đạc quan sát thuần (read-only timing telemetry) và thay đổi đúng **một yếu tố mỗi lượt**.

## 1. Công cụ & Quan sát bổ sung

- **Đối soát chỉ đọc sau tải (`SELECT` thuần, không ghi DB)**: `Smurf/tools/iot-v2-test/audit_boot_reconciliation.mjs` — đối soát theo `boot_id`, `tenant_id`, `device_id`, `seq` trên cả 3 bảng `ingest_receipts`, `telemetry_raw`, `outbox`, tách rạch ròi `notSent`, `sentNotSeenAtServer`, `savedButClientTimedOut`, `clientConfirmed`, `wsDelivered`, `domObserved`, bản ghi trùng và khoảng trống `seq`.
- **Quan sát độ trễ từng công đoạn (`GET /api/v2/metrics`)**:
  - `Smurf/services/web-backend/src/modules/v2/v2.controller.ts`: bổ sung `monitorEventLoopDelay` (p50/p95/p99/max), `processMemoryMb` và `?reset=1` để xóa cửa sổ thống kê giữa các bước đo.
  - `Smurf/services/web-backend/src/modules/pg/pg.service.ts` & `ingest-v2.service.ts`: mở rộng bộ đệm vòng lên `2.000` mẫu cho `workerPool.waitMs`, `ingest.latencyMs`, `ingest.txLatencyMs`.
  - `Smurf/services/web-backend/src/modules/v2/outbox-relay.service.ts`: đo `publishLagMs` (`created_at → published_at`) và `batchFlushMs` (p50/p95/p99).
- **Trình đo phân tầng & cô lập yếu tố**: `Smurf/tools/iot-v2-test/run_pr41_load_profiler.mjs`.

## 2. Kiểm toán chỉ đọc `boot_id` cũ của PR36 (`soak-mb-my1apa8k` · 10 trình duyệt)

Chạy `node Smurf/tools/iot-v2-test/audit_boot_reconciliation.mjs --boot-id soak-mb-my1apa8k --report docs/testing/iot-v2/pr36/load_120s_100dev_10browsers.json --out docs/testing/iot-v2/pr41/audit_pr36_soak_mb_my1apa8k.json`:

| Hạng mục đối soát (`soak-mb-my1apa8k`) | Số liệu thực đo trên PostgreSQL `agrimind_v2` |
| --- | ---: |
| Khớp tuyệt đối 3 bảng (`ingest_receipts` / `telemetry_raw` / `outbox`) | **`1.524` / `1.524` / `1.524`** (`0` lệch chéo, `0` pending, `0` dead-letter) |
| Bản ghi trùng (`duplicateBizKeys` / `duplicateEventIds`) | **`0` / `0`** trên cả 3 bảng |
| Phân bổ theo tenant | `tenant-148`: `1.264` (80 thiết bị) · `tenant-149`: `260` (20 thiết bị) |
| Khoảng trống `seq` | `100/100` thiết bị có `min_seq=0`, `max_seq=47`, **`3.276` khoảng trống nội bộ** trong `0..47`, và **`0` mẫu sau giây 47** |
| Phương trình đối chiếu (`12.000` danh định, `accountingEquationCheck = true`) | `notSent = 0` + `clientConfirmed = 618` + `savedButClientTimedOut = 906` + `sentNotSeenAtServer = 10.476` = **`12.000`** |
| WebSocket đã chuyển (`wsDelivered`) / DOM trình duyệt (`domObservedTotal`) | **`1.524` WS** (100% các bản ghi đã vào PG) · **`0` DOM** (10 Chrome trên máy chủ dùng chung bị đóng băng do hết bộ nhớ ảo) |

**Kết luận kiểm toán `soak-mb-my1apa8k`**: Backend và PostgreSQL vẫn đảm bảo tính nguyên tử tuyệt đối (`0` trùng, `0` lệch 3 bảng, `100%` mẫu vào PG đều ra WS). `10.476` mẫu thất lạc chưa bao giờ tới được máy chủ (dừng hẳn sau `seq=47`) do máy khách cùng laptop `15,71 GiB` bị bão hòa bộ nhớ ảo `97,3%` khi mở 10 Chrome.

## 3. Thang đo 0 trình duyệt (`10 → 25 → 50 → 100` thiết bị) & Cô lập từng yếu tố

*(Tất cả chạy ở `0` trình duyệt, tỉ lệ `80% A / 20% B`, `1 Hz`/thiết bị, tắt Ollama nền nên bộ nhớ ảo máy chủ còn `82,1%–88,2%`, `C:` trống `22,2–22,8 GB`; không đổi cấu hình PostgreSQL hay Windows.)*

| Bước & Tệp bằng chứng (`docs/testing/iot-v2/pr41/`) | Cấu hình (đổi 1 biến/lượt) | Đủ mẫu PG/WS | `schedLag` p95 | `srvPersist` p95 (A/B) | `pgPoolWait` p95 | `pgTx` p95 | `outboxLag` p95 | `wsE2E` p95 (A/B) | `serverEL` / `loadGenEL` p95 | Cổng ma trận gốc |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `step_01_10dev_60s_0b_burst.json` | 10 dev · 60s · burst · rec=0 *(guard đồng bộ)* | `600/600` | `3.000 ms`\* | `215 / 200 ms` | `4 ms` | `211 ms` | `1.022 ms` | `205 / 190 ms` | `20,9 / 34,2 ms` | FAIL\* (chỉ `schedLag`) |
| `step_02_25dev_60s_0b_burst.json` | 25 dev · 60s · burst · rec=0 *(guard đồng bộ)* | `1.500/1.500` | `3.175 ms`\* | `170 / 190 ms` | `93 ms` | `178 ms` | `800 ms` | `225 / 215 ms` | `21,1 / 34,9 ms` | FAIL\* (chỉ `schedLag`) |
| `step_03_50dev_60s_0b_burst.json` | 50 dev · 60s · burst · rec=0 *(guard đồng bộ)* | `3.000/3.000` | `3.350 ms`\* | `140 / 150 ms` | `119 ms` | `161 ms` | `1.186 ms` | `230 / 230 ms` | `21,3 / 35,5 ms` | FAIL\* (chỉ `schedLag`) |
| `step_04_100dev_60s_0b_burst_no_reconcile.json` | 100 dev · 60s · burst · **rec=0** *(guard đồng bộ)* | `6.000/6.000` | `1.400 ms`\* | `235 / 260 ms` | `63 ms` | `111 ms` | `307 ms` | `405 / 385 ms` | `23,0 / 34,5 ms` | FAIL\* (chỉ `schedLag`) |
| `step_05_100dev_60s_0b_burst_with_reconcile.json` | 100 dev · 60s · burst · **rec=1** (`262–315 ms/lần`) | `6.000/6.000` | `2.400 ms`\* | `205 / 205 ms` | **`96 ms`** (+52%) | **`141 ms`** (+27%) | **`426 ms`** (+39%) | `340 / 290 ms` | `23,2 / 36,0 ms` | FAIL\* (chỉ `schedLag`) |
| `step_06_100dev_60s_0b_staggered_no_reconcile.json` | 100 dev · 60s · **staggered** · rec=0 *(guard đồng bộ)* | `6.000/6.000` | `2.525 ms`\* | **`50 / 17 ms`** | **`0 ms`** | **`12 ms`** | `1.041 ms` | **`165 / 165 ms`** | `20,9 / 31,9 ms` | FAIL\* (chỉ `schedLag`) |
| **`step_07_100dev_120s_0b_burst_clean_loop.json`** | **100 dev · 120s · burst · rec=0 (guard bất đồng bộ)** | **`12.000/12.000`** | **`15 ms`** | **`130 / 145 ms`** | `100 ms` | `140 ms` | `1.114 ms` | **`145 / 165 ms`** (p99 `205/190`) | `22,7 / 35,2 ms` | **PASS** (0 trình duyệt) |
| **`step_08_100dev_120s_0b_staggered_clean_loop.json`** | **100 dev · 120s · staggered · rec=0 (guard bất đồng bộ)** | **`12.000/12.000`** | **`9 ms`** | **`18 / 17 ms`** | **`0 ms`** | **`22 ms`** | `1.055 ms` | **`165 / 165 ms`** (p99 `180/175`) | `20,9 / 31,7 ms` | **PASS** (0 trình duyệt) |

*\*Chú thích trung thực về Bước 1–6*: Trong 6 lượt đầu, lời gọi đồng bộ `await getResourceAndStorageAudit()` tại giây thứ 30 (chạy `powershell` + `docker stats` + `docker system df`) chặn vòng lặp phát 1 Hz khoảng 2–3 giây nên `schedLag p95` nhảy lên `1.400–3.350 ms` dù độ trễ event-loop Node chỉ `21–36 ms`. Sau khi tách bước kiểm tra tài nguyên sang chạy nền không chặn ở Bước 7–8, cả `100 dev × 120s` **burst** (`schedLag 15 ms`, `srvPersist 130/145 ms`, `ws p95 145/165 ms`) và **staggered** (`schedLag 9 ms`, `srvPersist 18/17 ms`, `pgPoolWait 0 ms`, `pgTx 22 ms`) đều **PASS 100%** mọi ngưỡng ma trận gốc (0 trình duyệt).

## 4. Tổng hợp nguyên nhân gốc đã được chứng minh bằng số liệu

1. **Nguyên nhân #1 làm PR36 `0 trình duyệt` trượt `serverPersist p95 = 920 / 1.075 ms`**:
   - Áp lực bộ nhớ ảo máy chủ dùng chung (`93,4%` commit ảo khi còn dịch vụ nền/Ollama ở PR36) kết hợp với **phát dồn đồng loạt 100 request tại `t = 0 ms`** (100 request tranh `PG_WORKER_POOL_MAX = 48` → `pgPoolWait p95 = 63–100 ms`, `pgTx p95 = 111–140 ms`).
   - Khi tắt tiến trình chiếm RAM dư thừa (commit ảo `86–88%`), ngay cả phát dồn `burst` 100 thiết bị × 120s đã hạ `serverPersist p95` xuống **`130 / 145 ms`** (đạt `<= 500 ms`); còn khi rải đều `staggered` 10 ms/thiết bị (vẫn đúng 100 req/s = 1 Hz/thiết bị như thiết bị thật độc lập), `pgPoolWait p95` về **`0 ms`**, `pgTx p95` còn **`22 ms`**, `serverPersist p95` còn **`18 / 17 ms`**.
2. **Nguyên nhân #2 (tác động truy vấn đối soát giữa chừng)**:
   - Chạy truy vấn `psql` quét `outbox` (`payload_json->>'boot_id'`) ngay giữa lúc đang phát tải 100 thiết bị tốn `262–315 ms/lần`, đẩy `pgPoolWait p95` tăng **+52%** (`63 → 96 ms`), `pgTx p95` tăng **+27%** (`111 → 141 ms`) và `outboxLag p95` tăng **+39%** (`307 → 426 ms`).
3. **Nguyên nhân #3 (vì sao `4` và `10` trình duyệt ở PR36 vẫn CHƯA ĐẠT)**:
   - Độ trễ vòng lặp Node phía máy chủ chỉ `20,9–23,2 ms` (không phải nghẽn CPU/event-loop ở NestJS). Giới hạn ở `4` và `10` phiên Chrome thật đến từ **chạy chung laptop `15,71 GiB` RAM** (Chrome + Node phát tải + WSL2 Docker cùng tranh bộ nhớ ảo tới `97,3%`). Chưa có máy thứ hai tách biệt để đo lại `4 / 10 / 50` trình duyệt trong điều kiện tương đương.

## 5. Kiểm toán dung lượng hiện tại (sau `step_08`) & Hạng mục giữ MỞ

| Thành phần lưu trữ | Đo thực tế sau Bước 8 (`step_08`) | Nhận xét |
| --- | ---: | --- |
| PostgreSQL tổng (`agrimind_v2`) | **`701,6 MB`** (`735.640.599 B`) | Tăng `+70,5 MB` sau `12.000` mẫu (`step_08`, `auto-purge = OFF`) |
| — `stream_checkpoints` / `outbox` / `telemetry_raw` / `ingest_receipts` | `237,8 MB` / `225,8 MB` / `114,6 MB` / `87,1 MB` | **`stream_checkpoints` phình TOAST/dead-tuple mạnh nhất** (`104 → 249 MB` qua 2 lượt 120s — ghi nhận thực tế, chưa tự chỉnh cấu hình PG) |
| PostgreSQL `pg_wal` | **`1,01 GiB`** (`1.056.964.608 B`) | Ổn định quanh `max_wal_size` |
| Redpanda `/var/lib/redpanda/data` | **`140,7 MB`** (`147.498.795 B`) | Tăng `~9,2 MB` sau `12.000` mẫu |
| Docker `system df` (Images / Volumes / Build Cache) | `16,51 GB` / `12,93 GB` / `19,49 GB` | Ổ `C:` còn trống `22,16 GB` (`D:` `57,16 GB`); RAM vật lý trống `2,60 / 15,71 GiB` |

**Các hạng mục giữ nguyên trạng thái MỞ / CHƯA ĐẠT (trung thực)**:
- **4 / 10 / 50 trình duyệt Chrome thật ở 100 thiết bị**: giữ MỞ (cần tách máy tạo tải + máy chạy Chrome riêng khỏi máy chủ Docker).
- **Chạy bền bỉ 30 phút (`180k` mẫu) & 8 giờ (`2,88M` mẫu) ở 100 thiết bị**: giữ MỞ (cần xử lý phình bảng `stream_checkpoints` / `outbox` bằng kế hoạch có kiểm chứng và dư địa đĩa ≥ `40 GiB` trên ổ Docker/PG).
- **Thiết bị ESP32 thật**: giữ MỞ (hạng mục phần cứng độc lập).

## 6. Quay lui

`git revert -m 1 <merge-commit-pr41>` và build lại `web-backend-v2` (chỉ loại bỏ bộ đếm quan sát trong `/api/v2/metrics` và các công cụ đo ở `Smurf/tools/iot-v2-test/`).
