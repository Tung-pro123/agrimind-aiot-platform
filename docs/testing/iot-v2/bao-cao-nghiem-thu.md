# Báo cáo Nghiệm thu Nền tảng AIoT Đa Người Dùng (AgriMind v2 · 1 Hz)

- **Ngày cập nhật (sau đợt sửa PR11–PR17):** 23/12/2026
- **Mốc mã nguồn gốc trước nâng cấp:** `990bd78` (`Tung-pro123/agrimind-aiot-platform`; các thay đổi PR00–PR17 nằm trong working tree chưa commit)
- **Môi trường thử cô lập:** `docs/engineering/compose.v2-test.yaml` (project `agrimind_v2_test`, 8 container: `postgres-v2` PostgreSQL 16 RLS, `redpanda-v2`, `mosquitto-v2` TLS 8883, `web-backend-v2`, `stream-engine-v2`, `database-saver-v2`, `agent-core-v2` `LLM_PROFILE=disabled`, `web-frontend-v2`; cổng cục bộ `13000/18000/18100/15432/18883/19092`)
- **Lưu ý giao thức môi trường thử:** Web & REST/WS thử trên **HTTP/WS loopback** (`http://127.0.0.1:18000`, `ws://127.0.0.1:18000/ws`, `http://localhost:13000`), **không phải HTTPS/WSS TLS thật**. Chỉ nhánh MQTT dùng TLS 8883 với CA tự ký nội bộ.
- **Trạng thái dữ liệu demo cũ (`smurf_platform`):** Giữ nguyên 100% (`http://127.0.0.1:3000` HTTP 200, `http://127.0.0.1:8000/api/v1/health` OK, `smurf_database.sqlite` còn nguyên vẹn).
- **Môi trường chạy lệnh:** Windows, Node `v24.13.0`, Python `3.10.11` (host) & `3.11` (container), Docker `29.8.0` / Compose `v5.5.1`, seed `20261223`.

---

## 1. Kết quả đối chứng Trước / Sau PR11–PR17 trên 5 lệnh kiểm tra độc lập của Codex

Tất cả 5 lệnh được chạy nguyên vẹn theo `docs/engineering/iot-da-nguoi-dung/05-ke-hoach-sua-loi-gemini.md`, **không sửa bất kỳ assertion hay kỳ vọng nào của bài kiểm thử Codex**.

| # | Lệnh kiểm thử | Trước PR11 (Baseline tái hiện lỗi) | Sau PR11–PR17 (Bản hiện tại) |
| --- | --- | --- | --- |
| 1 | `node Smurf/tools/iot-v2-test/run_t00.mjs` | **Đạt** (`12/12 checks`) | **Đạt** (`12/12 checks`) |
| 2 | `docker run ... -w /review/Smurf/services/ingestion-stream-engine ... -m unittest discover -v` | **Đạt** (`10/10` bài cũ) | **Đạt** (`14/14` bài — bổ sung hồi quy PR11/PR12 và PR14 `test_t09_recovery.py`) |
| 3 | `docker run ... -w /review ... docs/testing/iot-v2/review_stream_cases.py` | **LỖI 0/5** (tái hiện đủ `R01`, `R02`, `R04`, `R05`, `R06`) | **Đạt 5/5** (`OK` trong 0,034s) |
| 4 | `& .\docs\testing\iot-v2\review_late_pg.ps1` | **LỖI** (`Before: [(60, 30.0)]` → `After: [(60, 90.0)]`) | **Đạt** (`Before: [(60, 30.0)]` → `After: [(60, 30.0)]`) |
| 5 | `python -B docs/testing/iot-v2/review_mqtt_ack.py` | **LỖI** (`Samples: 120, publish: 120, attempts[0]: 1`) | **Đạt** (`Samples: 120, publish: 121, attempts[0]: 2`, giữ nguyên payload) |

### Kết quả các bộ kiểm thử bổ sung sau PR11–PR17

| Bộ kiểm thử | Lệnh chạy | Kết quả thực tế | Tệp bằng chứng |
| --- | --- | --- | --- |
| Build Frontend & Backend | `npm run build` (`web-backend`), `npx tsc --noEmit` & Docker `next build` (`web-frontend`) | **Đạt** (`exit=0`) | Output build trên 5 container v2 mới |
| PR13 Gửi bù mở rộng (MQTT/HTTPS/ESP32/cURL) | `python -B -m unittest Smurf/tools/iot-v2-test/test_pr13_retry.py -v` | **Đạt 5/5** (mất mạng 30s, tràn bộ đệm >300 mẫu báo `dropped_gap_count`, tách 409/422/401/429/503) | `Smurf/tools/iot-v2-test/test_pr13_retry.py` |
| PR16 Agent-Core RAG v2 (LLM-off, Mock LLM, Timeout, Thu hồi quyền, Rate limit) | `docker run ... -w /review/Smurf/services/agent-core ... -m unittest tests/test_rag_v2_isolation.py -v` | **Đạt 5/5** | `Smurf/services/agent-core/tests/test_rag_v2_isolation.py` |
| E2E 2 tài khoản sống trên stack v2 mới | `node Smurf/tools/iot-v2-test/run_acceptance_e2e.mjs` | **Đạt 12/12** (`T01, T03, T04, T05, T06, T07, T08, T10, T11, T12, T17, T20`) | [acceptance_e2e_evidence.json](acceptance_e2e_evidence.json) |
| Trình duyệt T13 (đổi tài khoản A → B cùng tab) | `node Smurf/tools/iot-v2-test/run_browser_t13.mjs` | **Đạt** (0 dữ liệu cũ của A sau khi đăng nhập B) | [evidence-session-a-30pct.png](evidence-session-a-30pct.png), [evidence-session-b-70pct.png](evidence-session-b-70pct.png) |
| Trình duyệt PR15 (đổi thiết bị < 1s, mất/nối WS, suy giảm trạng thái & độ trễ render) | `node Smurf/tools/iot-v2-test/run_pr15_browser.mjs` | **Đạt** (0 điểm lẫn thiết bị, reconnect bù `83,5%`, render `596 ms`, suy giảm `Trực tuyến → Chậm → Mất kết nối`) | [pr15_browser_verification.json](pr15_browser_verification.json) |
| Đối chiếu dữ liệu `telemetry_windows` vs `telemetry_raw` (PR11) | Truy vấn read-only PostgreSQL trên `agrimind_v2_test` trước khi nâng cấp | **0 bản ghi bị sai số R01** (4/4 cửa sổ `TUMBLING_1M` khớp 100% số mẫu & trung bình theo `source='live'`; 1 mẫu chênh 57 vs 58 thuộc `source='test'`) | Nhật ký truy vấn PR11 |
| Diễn tập sao lưu `pg_dump` → DB PostgreSQL sạch & kiểm tra lại RLS (T20) | `node Smurf/tools/iot-v2-test/run_t20_backup_restore.mjs` | **Đạt** (`dump=9,7 MB / 859 ms`, `restore=3.482 ms`, khớp 8/8 bảng, `agrimind_app` không ngữ cảnh = 0, chéo chủ = 0, chủ mình = 80) | [t20_backup_restore.json](t20_backup_restore.json) |

---

## 2. Migration mới & Phương án quay lui (PR11 / PR14)

- **Migration mới:** `Smurf/db/migrations/003_window_revisions_and_checkpoints.sql` (chỉ thêm mới, không xóa dữ liệu):
  - Thêm cột `binding_version INTEGER NOT NULL DEFAULT 1`, `revision INTEGER NOT NULL DEFAULT 1`, `is_partial BOOLEAN NOT NULL DEFAULT FALSE` vào `telemetry_windows`.
  - Tạo bảng `stream_checkpoints (consumer_group, topic, partition_id, last_offset, state_json, updated_at)` và cấp quyền cho `agrimind_worker`.
  - Ghi nhận phiên bản `003_window_revisions_and_checkpoints` vào `schema_migrations`.
- **Tương thích ngược & Quay lui:**
  - `saver_v2.py` tự kiểm tra sự tồn tại của 3 cột mở rộng (`_has_extended_window_cols`), vẫn chạy được trên schema 001 thuần (như `review_late_pg.ps1`).
  - Quay lui an toàn: dừng container v2, khôi phục ảnh trước đó (nếu cần), hoặc drop bảng `stream_checkpoints` và 3 cột `binding_version`, `revision`, `is_partial` mà không làm mất `telemetry_raw` hay `telemetry_windows`.

---

## 3. Bảng kết quả nghiệm thu T00–T20 (Cập nhật sau PR11–PR17)

| Mã | Hạng mục | Trạng thái | Ghi chú thực tế (phân biệt rõ đã kiểm chứng vs chưa kiểm chứng) |
| --- | --- | --- | --- |
| **T00** | Cố định mốc, fixture TS/Python, build 2 web | **Đạt** | `run_t00.mjs` 12/12, Python 14/14, `nest build` & `next build` đạt |
| **T01** | Chính sách quyền khách, A, B, admin, chuyên gia, thiết bị | **Đạt** | Khách `401`, `ADMIN`/`EXPERT` `403`, v1 cũ `410 Gone`, `agrimind_app` `NOBYPASSRLS` |
| **T02** | PostgreSQL RLS + pool `max=1` + trùng tên hiển thị | **Đạt** | `run_pr01_rls.mjs` trên cùng `pg_backend_pid` (0 rò rỉ) |
| **T03** | Hợp đồng từng nhóm API trong manifest | **Đạt** | Chéo chủ trả `404` qua RLS; RAG riêng không rò rỉ |
| **T04** | Đăng ký HTTPS, preview mapping, 60 mẫu & tần suất | **Đạt** | 60/60 biên nhận, tách `receivedEffectiveHz` (giờ nhận) vs `deviceEffectiveHz` (giờ thiết bị) |
| **T05** | MQTT qua TLS 8883, ACL broker, `/ack` & gửi bù (R03) | **Đạt (phần mềm)** | 60/60 MQTT TLS live + ACL chặn ghi chéo + `review_mqtt_ack.py` (`120/121/2`) + `test_pr13_retry.py` 5/5 |
| **T06** | Khử trùng gửi lại, xung đột `409` & `boot_id` mới | **Đạt** | `200` lặp / `409` xung đột (không đếm như đã lưu) / `202` boot mới |
| **T07** | Cách ly nguồn thử (`source=test`) khỏi dữ liệu thật | **Đạt** | Web Tester không làm thiết bị thật chuyển Trực tuyến; `DEMO_CONTROLS=0` |
| **T08** | Mất kết nối Redpanda & phục hồi Outbox | **Đạt** | `pause`/`unpause redpanda-v2`, 0 mẫu mất, outbox xả về `0` |
| **T09** | Phục hồi tiến trình gián đoạn & bản tin lỗi (PR14) | **Đạt** | `test_t09_recovery.py` khởi động lại giữa phút (mẫu #30) & sau mẫu bão #2 + bản tin lỗi (DLQ) khớp 100% lần chạy liên tục; restart live `stream-engine-v2` & `database-saver-v2` giữ checkpoint PG (`offset=3660`) |
| **T10** | Hai phiên WS độc lập & thu hồi quyền tức thì | **Đạt (HTTP/WS loopback)** | 0 frame chéo; thu hồi quyền ngắt `1008` + REST `403`. **Chưa kiểm chứng WSS TLS thật** |
| **T11** | Cửa sổ 1m/10m/1h `[start, end)`, dữ liệu muộn & hồ sơ cây (R01, R04, R06) | **Đạt** | Đạt `review_stream_cases.py` 5/5, `review_late_pg.ps1` (`60 / 30.0`), `test_v2_engine.py` & E2E live |
| **T12** | Quy tắc theo khả năng đo, đổi khu không kế thừa chuỗi (R02, R05) | **Đạt** | `WX-B` 3 mẫu mở `STORM` & tự đóng; `ZA→ZB` đóng `BINDING_CHANGED`, không kế thừa chuỗi hay bỏ quên cửa sổ ZA |
| **T13** | Đổi tài khoản A→B cùng trình duyệt & chuyển thiết bị nhanh (PR15) | **Đạt** | `run_browser_t13.mjs` + `run_pr15_browser.mjs` (0 lẫn điểm biểu đồ, reconnect bù, decay `Chậm→Mất kết nối`) |
| **T14** | Lịch sử gán khu, lệch đồng hồ & hồ sơ phiên bản hóa | **Đạt (unit + DB)** | Binding lịch sử theo `event_time`, loại lệch đồng hồ > +5 phút (`422` ingest + loại ở stream), hồ sơ `1, 2, 2` dưới 15 giây |
| **T15** | Nhiều bản sao gateway & trình duyệt chậm | **Chưa chạy (2 gateway)** | Đã có giới hạn bộ đệm `RESYNC_REQUIRED` + reconnect catch-up ở 1 gateway; **chưa chạy 2 bản sao NestJS + Redis Pub/Sub** |
| **T16** | Thiết bị vật lý ESP32 thật | **Chưa chạy** | Đã bổ sung bộ đệm RAM 30 mẫu + ghi rõ giới hạn trên web; **chưa thử trên phần cứng ESP32 thật** |
| **T17** | AI & RAG đa người dùng, LLM tắt vs có LLM, thu hồi quyền (PR16) | **Đạt (LLM-off + Mock LLM)** | E2E live (`LLM_PROFILE=disabled`) + `test_rag_v2_isolation.py` 5/5 (mock LLM, timeout fallback, thu hồi quyền giữa chừng `403`, rate limit `429` theo tenant). **Chưa chạy server LLM thật (Ollama/Gemini)** |
| **T18** | Đo tải 1 Hz đối soát chặt 4 tập ID & đo hiển thị trình duyệt (PR17) | **Đạt mốc ngắn 15s (có lưu ý p95)** | 10 & 100 thiết bị 1 Hz đạt **100% đủ ID trên cả PG và WS**, 0 trùng, 0 rò rỉ; render trình duyệt `596 ms`. Ở 100 thiết bị 80/20 trên 1 máy Docker Windows, Tenant B ingest p95 = `589 ms` (> 500 ms). **Chưa chạy:** 30 phút / 8 giờ, 50 trình duyệt thật, 1.000 thiết bị |
| **T19** | Diễn tập migration SQLite → PG & cách ly vô chủ | **Đạt** | `run_migration_drill.mjs` (3 hợp lệ + 3 cách ly, chạy lại 0 trùng, SQLite cũ giữ nguyên) |
| **T20** | Xuất dữ liệu riêng, sao lưu `pg_dump` & khôi phục DB sạch (PR17) | **Đạt (còn thiếu job xóa tự động)** | `privacy/export` đạt; `run_t20_backup_restore.mjs` đạt (`9,7 MB`, 8/8 bảng khớp, xác minh lại RLS sạch). **Chưa chạy:** job tự động xóa dữ liệu hết hạn 7/90 ngày |

---

## 4. Kết quả đo tải 1 Hz đối soát 4 tập ID (T18 · PR17 · Seed `20261223`)

Giao thức đo: `http_ws_loopback_NOT_TLS` (chưa phải HTTPS/WSS TLS thật).

| Kịch bản (80% A / 20% B) | Danh nghĩa (A / B) | Chấp nhận (A / B) | Lưu PG `telemetry_raw` (A / B) | Nhận WS duy nhất / Trùng | Thiếu PG / WS | Rò rỉ chéo | Ingest p50 / p95 / p99 (A) | Ingest p50 / p95 / p99 (B) | WS E2E p95 (A / B) |
| --- | --- | --- | --- | --- | --- | ---: | --- | --- | --- |
| **10 thiết bị · 15s** | 120 / 30 | 120 / 30 | **120 / 30 (100%)** | **120 / 30** (0 trùng) | **0 / 0** | **0** | 33 / 46 / 78 ms | 32 / 79 / 80 ms | 173 / 174 ms |
| **100 thiết bị · 15s** | 1.200 / 300 | 1.200 / 300 | **1.200 / 300 (100%)** | **1.200 / 300** (0 trùng) | **0 / 0** | **0** | 185 / 407 / 483 ms | 290 / **589** / 657 ms | 462 / 686 ms |

- **Độ trễ hiển thị trình duyệt thật (PR15):** `596 ms` từ lúc ingest đến khi DOM cập nhật giá trị mới (`pr15_browser_verification.json`).
- **Ghi nhận trung thực giới hạn công suất:** Trên máy Docker Windows cục bộ đơn lẻ, kịch bản 100 thiết bị @ 1 Hz (80% A / 20% B) đạt đủ 100% tập ID cả PG và WS với 0 rò rỉ, nhưng `p95` đường ingest của Tenant B là **`589 ms`** (vượt ngưỡng mục tiêu 500 ms) do tranh chấp CPU/IO trong cùng container PostgreSQL & NestJS đơn lẻ. Không công bố công suất ngoài mức đã đo.

---

## 5. Danh mục các hạng mục CHƯA KIỂM CHỨNG (không đánh dấu đạt)

1. **T15 (2 bản sao gateway + Redis Pub/Sub):** Chưa triển khai/thử nghiệm đa bản sao gateway.
2. **T16 (Phần cứng ESP32 vật lý thật):** Chưa nạp và kiểm chứng mất Wi-Fi/mất điện trên bo mạch ESP32 thật.
3. **TLS HTTPS/WSS công khai thật:** Các phép thử web & REST/WS hiện chạy trên HTTP/WS loopback (`localhost:13000/18000`).
4. **T17 với máy chủ LLM thật (Ollama/Gemini sống):** Mới kiểm thử chế độ LLM tắt (live) và chế độ gọi LLM qua mock client (unit test).
5. **T18 dài hạn & quy mô lớn:** Chưa chạy giữ tải 30 phút / 8 giờ, 50 trình duyệt đồng thời và mốc khảo sát 1.000 thiết bị.
6. **T20 job xóa dữ liệu tự động:** Chưa thiết lập cron/job tự dọn bản ghi `telemetry_raw` quá hạn 7 ngày và tổng hợp quá hạn 90 ngày.

---

## 6. Bằng chứng giao diện hai phiên độc lập (T13) & Tệp dữ liệu

| Phiên Nông dân A (`Độ ẩm 01` = 30% · Cà chua) | Phiên Nông dân B (cùng tên `Độ ẩm 01` = 70% · Nha đam) |
| :---: | :---: |
| ![Phiên A 30%](evidence-session-a-30pct.png) | ![Phiên B 70%](evidence-session-b-70pct.png) |

![Trang hướng dẫn kết nối đa người dùng 1 Hz](evidence-onboarding-v2.png)

Tệp bằng chứng JSON lưu tại `docs/testing/iot-v2/`:
- [acceptance_e2e_evidence.json](acceptance_e2e_evidence.json)
- [pr15_browser_verification.json](pr15_browser_verification.json)
- [load_10dev_15s.json](load_10dev_15s.json)
- [load_100dev_15s.json](load_100dev_15s.json)
- [migration_t19_evidence.json](migration_t19_evidence.json)
- [t20_backup_restore.json](t20_backup_restore.json)

---

## 7. Đợt cập nhật sau PR17 (PR18–PR22 · Sửa R07–R10, Tối ưu hiệu năng, T15 Đa Gateway, T17 Ollama Thật & T20 Tiếp tục sau khôi phục)

Mốc gốc trước đợt này: `71d96eb`. Giữ nguyên toàn bộ báo cáo PR11–PR17 phía trên để so sánh trước/sau.

### 7.1 Đối chứng Trước / Sau R07–R10 và Tối ưu PR20

| Hạng mục | Trước PR18 (`71d96eb`) | Sau PR18–PR22 | Bằng chứng |
| --- | --- | --- | --- |
| `review_pr18_recovery.py` (`R07, R08, R09`) | **Lỗi 0/3** (ghi đè checkpoint lỗi SELECT, commit offset lỗi INSERT, phân vùng 0 mất còn `20/60`) | **Đạt 3/3** + **18/18** `unittest discover` + diễn tập **2 phân vùng / 2 worker** sống đạt `60/60` cả 2 thiết bị, 0 cảnh báo lặp | [pr18/pr18_evidence.json](pr18/pr18_evidence.json) |
| `test_pr19_r10_collision.mjs` (`R10`) | **Lỗi Case 1a** (`evt-3db4256b-boot01-1` trùng giữa `test` & `live`, 3.663 biên nhận / 3.662 outbox) | **Đạt 4/4 case** (`event_id` UUID v4 duy nhất, giao dịch 1:1 `outbox`, hỗ trợ trùng 8 ký tự đầu UUID, 2 request đồng thời, phát lại HTTPS→MQTT & `409`) | [pr19/pr19_evidence.json](pr19/pr19_evidence.json) |
| Checkpoint `--measure` (10 thiết bị @ 1 Hz, 600s) | `5.631.763 bytes` (`75,97 ms`) | **`931.358 bytes` (`12,53 ms`)** (**-83,5% dung lượng, 6,1x nhanh hơn**) | [pr20/pr20_summary.json](pr20/pr20_summary.json) |
| Đo tải 100 thiết bị 15s (80% A / 20% B, `STRICT_ACCEPTANCE=1`) | B RTT p95 = `589 ms` (> 500 ms), chưa tách server persist & lịch đơn điệu | **A-trước:** server persist p95 A=`91 ms`/B=`180 ms`, HTTP RTT p95 A=`240 ms`/B=`313 ms`, WS p95 A=`279 ms`/B=`274 ms`, cảnh báo=`233 ms`; **B-trước:** server persist p95 A=`114 ms`/B=`89 ms`, cảnh báo=`137 ms`; **100% đủ ID (0 thiếu/thừa/trùng/rò rỉ)** | [pr20/pr20_summary.json](pr20/pr20_summary.json), [pr20/load_10dev_15s_pr20.json](pr20/load_10dev_15s_pr20.json) |
| `T15` Đa gateway sống (`18000` + `18001`) | Chưa chạy 2 gateway | **Đạt:** cả 2 gateway nhận đồng thời 5/5 mẫu (0 rò rỉ), `FOR UPDATE SKIP LOCKED` outbox, thu hồi A trên GW1 cắt tức thì WS A trên GW2 (`1008` + REST `403`) qua PG `LISTEN/NOTIFY` | [pr21/pr21_evidence.json](pr21/pr21_evidence.json) |
| `T17` LLM thật (Ollama `qwen2.5:7b`) & dự phòng mất AI | Mới có mock LLM + LLM tắt | **Đạt:** Ollama `qwen2.5:7b` thật trả lời có căn cứ riêng biệt A (30%/ZA + tài liệu riêng) vs B (70%/ZB, 0 trích dẫn rò rỉ từ A), timeout `0.001s` fallback giữ đủ số đo; tạm dừng `agent-core-v2` vẫn ingest `202` và fallback trả `74%`; `fuzzy-agent`/`ai-agent` giữ tắt | [pr21/pr21_live_ollama_evidence.json](pr21/pr21_live_ollama_evidence.json), [pr21/pr21_evidence.json](pr21/pr21_evidence.json) |
| `T20` Khôi phục DB sạch + **tiếp tục tính cửa sổ & phát sự kiện** + đếm thử lưu giữ | Chưa kiểm tra tiếp tục tính toán sau khôi phục & chưa đếm thử lưu giữ | **Đạt:** `pg_dump` 13,7 MB (`791 ms`) → khôi phục (`1.885 ms`) khớp 10/10 bảng → RLS sạch → nạp `stream_checkpoints` v2 (`offset=7128`) tính tiếp cửa sổ `60/60` & chèn biên nhận/outbox mới thành công; đếm thử lưu giữ chỉ đọc (`autoPurgeEnabled=false`, 0 hàng bị xóa) | [pr22/t20_post_pr18_19_restore.json](pr22/t20_post_pr18_19_restore.json), [pr22/retention_dry_run.json](pr22/retention_dry_run.json) |
| HTTPS/WSS TLS môi trường thử | Mới chạy HTTP/WS loopback | **Đạt trên CA thử cục bộ (`127.0.0.1:18443`):** client không tin cậy CA bị chặn (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`), HTTPS ingest `202` và WSS nhận frame qua **TLSv1.3 (`TLS_AES_256_GCM_SHA384`)** | [pr22/tls_https_wss_test_env.json](pr22/tls_https_wss_test_env.json) |

### 7.2 Hạng mục còn lại CHƯA KIỂM CHỨNG sau PR22 (giữ nguyên trạng thái mở)

1. **T16 — Phần cứng ESP32 vật lý thật:** Chưa nạp firmware và thử mất Wi-Fi/mất điện trên bo mạch thật (chưa có thiết bị vật lý gắn kèm).
2. **T18 dài hạn & quy mô lớn:** Chưa chạy giữ tải **100 thiết bị + 50 trình duyệt thật trong 30 phút (180.000 mẫu)**, **8 giờ**, và mốc khảo sát **1.000 thiết bị**.
3. **TLS tên miền công khai Internet & Chính sách xóa tự động:** TLS mới xác minh với CA thử cục bộ; tính năng tự xóa dữ liệu cũ cố tình chưa bật khi chưa có chính sách lưu giữ được phê duyệt.
