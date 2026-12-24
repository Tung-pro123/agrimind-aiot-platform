# PR36 · Báo cáo xác định giới hạn tải bằng thử nghiệm tách biệt (sau PR35)

Ngày: 24/12/2026 · Mốc chạy: `f4b56f3` · Cổng chấm: `evaluateMultiBrowserSoakAcceptance` (PR35 chặt, trả mã lỗi khi bất kỳ tiêu chí bắt buộc nào chưa đạt). Tự động xóa dữ liệu (`auto-purge`): **TẮT**. Ngưỡng dừng an toàn đĩa: `MIN_FREE_DISK_GB = 8 GB`.

## 1. Bảng so sánh 3 mức tải tách biệt (100 thiết bị · 1 Hz · 120 giây · 80% A / 20% B) & Phục hồi

Tất cả chạy bằng cùng công cụ [run_multi_browser_soak.mjs](../../../Smurf/tools/iot-v2-test/run_multi_browser_soak.mjs), cùng cấu hình 80 thiết bị A / 20 thiết bị B, trên cùng laptop Windows (`i7-13620H`, `15,71 GiB` RAM vật lý dùng chung máy chủ Docker + máy tạo tải + Chrome). Mọi tệp chạy (kể cả lần không đạt) được giữ nguyên riêng biệt.

| Lượt đo & Tệp bằng chứng | Chrome thật | Đủ mẫu PG/WS | Lỗi HTTP theo mã | `scheduleLag` p95 | `serverPersist` p95 (A/B) | `wsEndToEnd` p95 (A/B) | Chrome RAM / Bộ nhớ ảo Windows | Kết luận cổng PR35 |
| --- | ---: | --- | --- | ---: | ---: | ---: | --- | --- |
| **Lượt 1 · 0 trình duyệt** (`load_120s_100dev_0browsers.json`) | `0` (`NOT_MEASURED`) | **`12.000/12.000`** (`0` rò rỉ) | **`0`** (`{}`) | **`15 ms`** | `920 / 1.075 ms` (> 500 ms) | `905 / 945 ms` | `0 MB` / `32,9 / 35,3 GB` (`93,4%`) | **FAIL** (chỉ trượt `serverPersist p95 > 500 ms`) |
| **Lượt 2 · 4 trình duyệt** (`load_120s_100dev_4browsers.json`) | `4` (`2` liên tục + `2` ngắt 6s) | **`12.000/12.000`** (`0` rò rỉ) | **`0`** (`{}`) | `590 ms` (> 250 ms) | `510 / 575 ms` (> 500 ms) | `1.600 / 1.675 ms` | `1.771 MB` / `~34,5 GB` (`C:` đảo `12,5→17,1 GB`) | **FAIL** (`scheduleLag`, `serverPersist`, thiếu `27–30` mẫu DOM & phục hồi `21,8 s`) |
| **Lượt 3 · 10 trình duyệt** (`load_120s_100dev_10browsers.json`) | `10` (`8` liên tục + `2` ngắt) | `618` xác nhận + `906` lưu trễ (`0` rò rỉ) | **`11.382`** (`100% NET_23` TimeoutError; **`0` lỗi 429/5xx**) | **`18.500 ms`** (`max 23.530 ms`) | **`350 / 350 ms`** (trên mẫu về kịp) | `13.000 / 13.500 ms` | **`2.956 MB`** / **`36,3 / 37,3 GB` (`97,3%`)** | **FAIL** (bão hòa bộ nhớ ảo máy khách, treo CDP >10s) |
| **Phục hồi sau quá tải** (`recovery_after_10browsers_10dev_20s_2browsers.json`) | `2` (`1` liên tục + `1` ngắt 3s) | **`200/200`** (`0` rò rỉ) | **`0`** (`{}`) | **`< 50 ms`** | **`<= 500 ms`** | **`<= 2.000 ms`** | `891,5 MB` / `C:` `16,66 GB` | **PASS 100%** (DOM `100%` trực tiếp, p95 `835 ms`, ngắt/nối đạt) |

*(Ghi chú bổ sung về Lượt 3 lần chạy đầu: trước khi thêm cơ chế bắt lỗi timeout CDP, 10 phiên Chrome làm chính lệnh CDP `Network.emulateNetworkConditions(true)` quá hạn `> 10 s` tại giây 42 — xác nhận Chrome trên máy khách bị treo cứng do hết bộ nhớ ảo.)*

## 2. Chẩn đoán nguyên nhân 973 lỗi (PR31) / 11.382 lỗi (PR36 Lượt 3) & Hướng quyết định

1. **Nguyên nhân chính ở mức 10 phiên Chrome — Bão hòa bộ nhớ ảo máy khách dùng chung (KHÔNG phải sập backend hay rate-limit):**
   - Trong `load_120s_100dev_10browsers.json`, toàn bộ `9.102` lỗi A + `2.280` lỗi B đều mang mã **`NET_23` (`DOMException.TimeoutError` 10 giây phía `fetch` máy khách)**; **`0` mã HTTP 429**, **`0` mã HTTP 5xx**, **`0` rò rỉ chéo**.
   - Đáng chú ý: máy chủ vẫn tiếp tục ghi thành công thêm **`766` bản ghi A + `140` bản ghi B** (`extraInReceipts/Raw/Outbox/Ws`) sau khi máy khách tự hủy vì quá hạn 10s, với `serverPersist` p95 đạt **`350 ms`** và `web-backend-v2` chỉ dùng `79 MiB` RAM (`6–25%` CPU), `0` container bị OOM/restart.
   - Đồng thời bộ nhớ ảo Windows chạm trần **`36,3 / 37,3 GB` (`97,3%`)** khi 10 phiên Chrome (`2.956 MB`) + Node phát tải (`423 MB`) chạy chung laptop `15,71 GiB` với WSL2 Docker Desktop.
2. **Phát hiện phụ quan trọng ở mốc 0 trình duyệt (chỉ lộ ra khi tách riêng Lượt 1):**
   - Ngay cả khi không mở Chrome (`0` lỗi HTTP, `12.000/12.000` đầy đủ, `scheduleLag` p95 `15 ms`), `serverPersist` p95 vẫn lên `920/1.075 ms` (> 500 ms) do máy chủ dùng chung laptop đã sử dụng `93,4%` commit ảo (`32,9 / 35,3 GB`) cộng tranh chấp ghi đĩa trên `outbox` (`157 MB`) và `stream_checkpoints` (`57 MB` cho 1 dòng sống + 11 dead tuple TOAST).
3. **Khuyến nghị kỹ thuật (trước khi viết lại dịch vụ):**
   - **Bước 1 (Hạ tầng đo tách biệt):** Tách máy tạo tải + máy mở Chrome (≥ `32 GiB` RAM) khỏi máy chạy Docker server (≥ `16 GiB` RAM riêng, SSD trống ≥ `40 GiB`) rồi đo lại `0 / 4 / 10 / 50` phiên.
   - **Bước 2 (Tối ưu PostgreSQL nếu `serverPersist p95` vẫn > 500 ms trên máy server riêng):** Cấu hình `autovacuum` tích cực cho `stream_checkpoints` (giảm phình TOAST `57 MB`) và `outbox` (`157 MB`).

## 3. Kiểm toán dung lượng thực tế (Docker, PostgreSQL, WAL, Redpanda) & Điều kiện dừng

Đo thực tế tại mốc `136.462` bản tin gốc trong `agrimind_v2` (chưa bật `auto-purge`):

| Thành phần lưu trữ | Dung lượng thực đo | Tốc độ tăng đo được (`100` thiết bị · `1 Hz`) | Ngoại suy `30 phút` (`180k` mẫu) | Ngoại suy `8 giờ` (`2,88M` mẫu) |
| --- | ---: | --- | ---: | ---: |
| PostgreSQL tổng (`agrimind_v2`) | `283–482 MB` (tùy chu kỳ vacuum) | `53,9–64,8 MB/phút` trước vacuum (~`2,84 KB/mẫu` sau ổn định) | `~0,5–1,9 GB` | `~8,2–30,4 GiB` |
| — Trong đó `outbox` / `raw` / `receipts` / `checkpoints` | `157` / `85` / `64` / `57 MB` | Phình TOAST `stream_checkpoints` + `outbox` dead tuples | — | — |
| PostgreSQL `pg_wal` | `721–788 MB` (xoay vòng) | `~0,75–1,0 GB` ổn định (`max_wal_size`) | `~1,0 GB` | `~1,0–2,0 GB` |
| Redpanda `/var/lib/redpanda/data` | `88–109 MB` (`du -sb`) / `500 MB` (`du -sm` phân bổ) | `+4,1 MB/phút` | `~0,12 GB` (+ segment) | `~2,0 GiB` |
| Docker trên ổ `C:` (`docker system df`) | Ảnh `16,51 GB` · Volume `12,16 GB` · Cache `19,34 GB` | Ổ `C:` trống dao động `12,52–17,13 GB` (phụ thuộc pagefile Windows) | Dư địa an toàn trên mức dừng `8 GB` chỉ còn `4,5–9 GB` | **KHÔNG ĐỦ Ổ ĐĨA** (cần ≥ `40 GiB` trống cho DB + WAL + Redpanda + bản sao `pg_dump`) |

## 4. Hạng mục giữ trạng thái MỞ / CHƯA ĐẠT (trung thực theo dữ liệu)

- **30 phút (`180.000` bản tin) & 8 giờ (`2.880.000` bản tin) ở 100 thiết bị 1 Hz:** **CHƯA ĐẠT / GIỮ MỞ** — chưa chạy trên laptop hiện tại vì: (a) ngay ở 120s với 0 trình duyệt, laptop dùng chung đã vượt `500 ms` `serverPersist p95` do commit ảo `93,4%`, và (b) dư địa đĩa ổ `C:` trên ngưỡng dừng `8 GB` không đủ an toàn cho chạy 8 giờ không dọn dữ liệu + bản sao lưu.
- **50 phiên Chrome thật đồng thời:** **CHƯA ĐẠT / GIỮ MỞ** — cần máy khách chạy Chrome tách biệt ≥ `32 GiB` RAM.
- **Tự động xóa dữ liệu (`auto-purge`):** Giữ **TẮT** theo đúng yêu cầu.

## 5. Quay lui

PR36 chỉ bổ sung số liệu `walBytes`, `redpandaDataBytes`, `newestValueAgePerSecMs` và xử lý bắt lỗi CDP trong `run_multi_browser_soak.mjs` cùng các báo cáo JSON/Markdown tại `docs/testing/iot-v2/pr36/`; quay lui bằng `git revert <merge-commit-pr36>`.
