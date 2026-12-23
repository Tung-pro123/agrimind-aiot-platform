# PR31 · Báo cáo kiểm chứng chạy 1 Hz theo mức tải, nhiều trình duyệt thật, phục hồi & dung lượng

Ngày: 23/12/2026 · Mốc cơ sở: `dc252ec` · Giao thức thử: `http://127.0.0.1:18000` & `ws://127.0.0.1:18000/ws` (cục bộ — **TLS công khai trên Internet: CHƯA ĐO**). Tự động dọn dữ liệu (auto-purge): **TẮT**.

## 1. Cấu hình máy thử & Kiểm tra dung lượng trước khi chạy

- **CPU:** 13th Gen Intel(R) Core(TM) i7-13620H (10 cores / 16 threads)
- **RAM máy chủ + máy tạo tải dùng chung:** Tổng `15,71 GiB` (trống `3,07–3,39 GiB` sau khi giải phóng Ollama; WSL2 Docker Desktop cấp tối đa `7,61 GiB`)
- **Ổ đĩa:** `C:` trống `15,62 GiB` trước Mốc 2 → `14,64 GiB` sau các lượt chạy (Docker Desktop vhdx nằm trên `C:`); `D:` trống `57,17 GiB`
- **Tài nguyên 8 container máy chủ (`agrimind_v2_test`) dưới tải 100 thiết bị 1 Hz:** Tổng `< 15%` CPU và `< 1,0 GiB` RAM (`postgres-v2` ~366 MiB, `redpanda-v2` ~246 MiB, `agent-core-v2` ~142 MiB, `stream-engine-v2` ~85 MiB, `web-backend-v2` ~61 MiB, `web-frontend-v2` ~58 MiB, `database-saver-v2` ~23 MiB, `mosquitto-v2` ~2,4 MiB).
- **Ngưỡng bảo vệ đĩa (`MIN_FREE_DISK_GB=8`):** Đã gắn kiểm tra trống `C:` trước và trong mỗi lô để dừng an toàn trước khi đầy đĩa.

## 2. Mốc 1 · 120 giây · 100 thiết bị · 1 Hz · 3 thứ tự (`a_first`, `reverse`, `interleaved`)

Mỗi lượt: `12.000` bản tin (`9.600` Tenant A [80%] + `2.400` Tenant B [20%]), **50 kết nối WebSocket đồng thời** (`2` đối soát chính + `48` phiên phụ kiểm tra sống đến cuối) + **1 trang Chrome thật** đo DOM theo ID chính xác (`PR29`, `STRICT_ACCEPTANCE=1`).

| Thứ tự | Tệp bằng chứng | PG / Outbox / WS | 48 WS phụ sống | Lag lịch p95 | Ghi PG p95 (A / B) | WS p95 (A / B) | DOM trực tiếp / Chưa giải thích | DOM p95 / p99 | Tăng DB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `a_first` | `m1_120s_a_first.json` | 100% / 100% / 100% (`0` rò rỉ) | `48/48` (`0` ngắt) | `15 ms` | `235 / 310 ms` | `375 / 380 ms` | `120/120` / **`0`** | `920 / 935 ms` | `64,17 MB/phút` |
| `reverse` | `m1_120s_reverse.json` | 100% / 100% / 100% (`0` rò rỉ) | `48/48` (`0` ngắt) | `15 ms` | `175 / 140 ms` | `280 / 235 ms` | `120/120` / **`0`** | `1.075 / 1.100 ms` | `7,24 MB/phút`* |
| `interleaved` | `m1_120s_interleaved.json` | 100% / 100% / 100% (`0` rò rỉ) | `48/48` (`0` ngắt) | `15 ms` | `105 / 85 ms` | `150 / 155 ms` | `120/120` / **`0`** | `1.075 / 1.082 ms` | `18,87 MB/phút`* |

*\*PostgreSQL autovacuum/checkpoint tái sử dụng trang trống giữa các lượt liên tiếp; tốc độ tăng trước vacuum dao động ~`19–71 MB/phút` (ngoại suy 8 giờ khoảng `9–33 GiB` chưa tính WAL/Redpanda/bản sao).*

## 3. Mốc 2 · Công cụ nhiều trình duyệt Chrome thật tách biệt (`run_multi_browser_soak.mjs`)

Đã xây dựng công cụ dùng Chrome DevTools `Target.createBrowserContext` mở nhiều phiên trình duyệt hoàn toàn tách biệt (cookie, bộ nhớ, WebSocket, cây React và DOM riêng), theo dõi `data-event-id` trên từng phiên và kiểm thử ngắt/nối mạng giữa chừng (`Network.emulateNetworkConditions`), đo tách biệt RAM máy tạo tải so với container máy chủ.

- **Lượt đạt trong giới hạn RAM máy thử — 4 phiên Chrome tách biệt · 100 thiết bị · 120 giây (`m2_4browsers_120s_100dev.json`):**
  - **Đầy đủ dữ liệu:** `9.600/9.600` (A) + `2.400/2.400` (B) ở `receipts`, `telemetry_raw`, `outbox`, `WS`; `0` rò rỉ WS; `0` rò rỉ chữ chéo tài khoản trong DOM cả 4 phiên.
  - **2 phiên chạy liên tục:** `100%` mẫu được giải trình (`>= 98,33%` quan sát trực tiếp, `0` chưa giải thích, `0` quá hạn), **p95 DOM xấu nhất = `800 ms`** (≤ 2.000 ms).
  - **2 phiên thử ngắt mạng 6 giây giữa chừng:** `2/2` tự nối lại và bắt kịp số thứ tự mới nhất (`caughtUpAfterReconnect=true`).
  - **RAM phía máy tạo tải:** 4 phiên Chrome chiếm `1.745,3 MiB` (~`436 MiB`/phiên Chrome trên Windows).
- **Lượt đo ngưỡng bão hòa máy tạo tải — 10 phiên Chrome tách biệt (`m2_10browsers_120s_100dev.json` — KHÔNG ĐẠT DO THIẾU RAM MÁY KHÁCH):**
  - 10 phiên Chrome trên cùng laptop `15,71 GiB` chiếm `3.230,3 MiB` (vượt `3,07 GiB` RAM trống ban đầu → swap Windows khiến `scheduleLag` máy phát tải tăng lên p95 `3.975 ms`, `756` gói A & `217` gói B lỗi gửi phía khách).
  - Tuy nhiên, **toàn bộ 8 container máy chủ vẫn dư tải** (`serverPersist` p95 `88/98 ms`, `< 15%` CPU, `< 1 GiB` RAM, `0` rò rỉ chéo).
  - **Kết luận trung thực về Mốc 2 & Mốc 3:** Hạng mục **50 phiên trình duyệt thật đồng thời**, **30 phút (`180.000` bản tin)** và **8 giờ (`2.880.000` bản tin)** **CÒN MỞ / CHƯA ĐẠT** trên laptop hiện tại vì cần máy tạo tải riêng ≥ `24–32 GiB` RAM (tách khỏi máy chủ) và ổ đĩa trống ≥ `40 GiB` (hiện `C:` chỉ còn `14,64 GiB`).

## 4. So sánh chạy liên tục vs Khởi động lại trực tiếp & Khôi phục DB sau PR28

- **Chạy liên tục vs Khởi động lại `stream-engine-v2` giữa tải 1 Hz (`pr31_restart_vs_continuous.json`):**
  - Lượt liên tục (`45s`, `20` thiết bị): `900/900` (`100%` PG/WS, `0` trùng, persist p95 `34/33 ms`, WS p95 `180/180 ms`, checkpoint `v4`).
  - Lượt restart giữa chừng (`docker restart agrimind_v2_test-stream-engine-v2-1` tại giây 15): `900/900` (`100%` PG/WS, `0` trùng, persist p95 `56/57 ms`, WS p95 `175/175 ms`), thời gian khởi động container `3.691 ms`, **khôi phục tiến offset checkpoint `v4` sau `4.373 ms`** (`109.440 → 109.500 → 110.060`).
- **Sao lưu & khôi phục toàn bộ DB sang PostgreSQL 16 mới sau PR28 (`pr31_post_pr28_restore_parity.json`):**
  - Dung lượng dump: **`178,50 MB`** (`5,69 s` dump, `12,61 s` restore).
  - Khớp chính xác **10/10 bảng** (`110.062` `ingest_receipts` & `telemetry_raw`, `110.061` `outbox`, `13.874` `telemetry_windows`, `153` `alerts`, `1` `stream_checkpoints` phiên bản **`v4`** tại offset `110.060`).
  - `0` cảnh báo mở mâu thuẫn, `0` rò rỉ RLS khi thiếu/sai ngữ cảnh, `100%` tương đương chuỗi cảnh báo (`OPEN RAIN → LEVEL_CHANGED → OPEN STORM → RECOVERED`) và cửa sổ `1m / 1h` so với chạy liên tục.

## 5. Lệnh tái chạy (cho máy chủ soak chuyên dụng khi đủ RAM & đĩa)

```powershell
# Mốc 1 (3 thứ tự x 120s x 100 thiết bị x 50 WS + 1 Chrome DOM)
foreach ($ord in @("a_first","reverse","interleaved")) {
  $env:LOAD_DEVICES="100"; $env:LOAD_DURATION_SEC="120"; $env:CHUNK_SEQ_SIZE="60"; $env:EXTRA_WS_SESSIONS="48"
  $env:MEASURE_DOM="1"; $env:REQUIRE_DOM_MEASUREMENT="1"; $env:STRICT_ACCEPTANCE="1"; $env:ORDER_MODE=$ord
  $env:LOAD_OUT_FILE="docs/testing/iot-v2/pr31/m1_120s_${ord}.json"
  node Smurf/tools/iot-v2-test/run_load_1hz.mjs
}

# Mốc 2 (tăng BROWSER_SESSIONS=50, SOAK_DURATION_SEC=1800 trên máy khách >=32 GiB RAM & đĩa >=40 GiB)
$env:LOAD_DEVICES="100"; $env:SOAK_DURATION_SEC="120"; $env:BROWSER_SESSIONS="4"; $env:CONTEXTS_PER_CHROME="2"
$env:DISCONNECT_TEST_COUNT="2"; $env:MIN_FREE_DISK_GB="8"; $env:SOAK_OUT_FILE="docs/testing/iot-v2/pr31/m2_4browsers_120s_100dev.json"
node Smurf/tools/iot-v2-test/run_multi_browser_soak.mjs

# So sánh restart sống vs liên tục & khôi phục DB mới sau PR28
node Smurf/tools/iot-v2-test/test_pr31_restart_vs_continuous.mjs
$env:RESTORE_OUT_FILE="docs/testing/iot-v2/pr31/pr31_post_pr28_restore_parity.json"
node Smurf/tools/iot-v2-test/test_pr27_restore_parity.mjs
```

## 6. Quay lui

PR31 chỉ bổ sung công cụ kiểm thử tải & phục hồi trong `Smurf/tools/iot-v2-test/` và hồ sơ bằng chứng `docs/testing/iot-v2/pr31/`, không thay đổi mã dịch vụ hay dữ liệu vận hành; có thể quay lui an toàn bằng `git revert <merge-commit-pr31>`.
