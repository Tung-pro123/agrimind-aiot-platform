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

---

## 8. Đợt cập nhật sau PR22 (PR23–PR27 · Sửa R11–R14, AI Ollama từ trình duyệt, Bộ đối soát hằng RAM & Khôi phục hậu PR24)

Mốc gốc trước đợt này: `fed5465`. Toàn bộ kiểm thử độc lập của Codex (`review_stream_cases.py`, `review_pr18_recovery.py`, `review_pr23_stream.py`, `review_pr23_alert_pg.ps1`, `review_late_pg.ps1`, `review_mqtt_ack.py`) được chạy nguyên vẹn không sửa assertion.

### 8.1 Đối chứng Trước / Sau R11–R14 và Hồi quy toàn phần R01–R14

| Mã / Bộ kiểm thử | Trước PR23 (`fed5465`) | Sau PR23–PR27 | Commit & Bằng chứng |
| --- | --- | --- | --- |
| `review_pr23_stream.py` (`R11–R14`) | **Lỗi 0/4** (`RAIN OPEN` sót, `STORM` mở trên mẫu cũ 1h, giờ đếm `251`, giờ im lặng trả `[]`) | **Đạt 4/4** (`OK` trong `0,628s`) | `1384a15`, `996bcf0`, [pr24_evidence.json](pr24/pr24_evidence.json) |
| `review_pr23_alert_pg.ps1` (`R11` PG 16 tạm) | **Lỗi** (`[('RAIN', 'OPEN'), ('STORM', 'CLOSED')]`) | **Đạt** (`2 OPEN RAIN`, `5 CLOSE RAIN`, `5 OPEN STORM`, `7 CLOSE STORM` → `[('RAIN', 'CLOSED'), ('STORM', 'CLOSED')]`) | `1384a15`, [pr23_e2e_evidence.json](pr23/pr23_e2e_evidence.json) |
| PR23 E2E HTTP → Stream → PG → WSS → Chrome Dashboard & AI (`test_pr23_e2e_alerts.mjs`) | Chưa có | **Đạt:** 3 mẫu bão cũ 1h báo `Dữ liệu cũ` trên Web/AI & 0 cảnh báo mở; chuỗi `RAIN → ACK (vẫn OPEN) → 2 STORM (chưa nâng) → 3 STORM (CLOSE RAIN LEVEL_CHANGED giữ ack_at + OPEN STORM) → 2 NORMAL` cho 0 cảnh báo mở trên PG, API & Chrome DOM | `1384a15`, [pr23_e2e_evidence.json](pr23/pr23_e2e_evidence.json) |
| PR24 Checkpoint v3 (`SeqIntervalSet`) & T09 2 phân vùng sống (`test_pr18_live_2part.py`) | Checkpoint 600s = `931 KB`, toàn cục 20k khóa | **Đạt:** Checkpoint 600s giảm còn **`563 KB` (`10,82 ms`, -90% so với trước PR20)**; 100 thiết bị x 300s = `2,60 MB` / RAM `11,47 MB`; T09 2 phân vùng/2 worker đạt `60/60`, 0 cảnh báo lặp, tương thích ngược `v1/v2` | `996bcf0`, [pr24_evidence.json](pr24/pr24_evidence.json) |
| **Hồi quy toàn bộ R01–R10 & Nền tảng** | — | **Đạt toàn bộ:** `run_t00.mjs` **12/12**, Stream `unittest discover` **29/29**, `review_stream_cases.py` **5/5**, `review_pr18_recovery.py` **3/3**, `review_late_pg.ps1` (`60/30.0`), `review_mqtt_ack.py` (`120/121/2`), `test_pr13_retry.py` **5/5**, `test_pr19_r10_collision.mjs` **4/4**, Agent-Core `pytest` **225 passed / 3 skipped**, `tsc --noEmit` 2 web = `0 lỗi`, demo cũ `8000` = `HTTP 200` | Nhật ký hồi quy PR27 |

### 8.2 Kết quả PR25 — AI Ollama thật (`qwen2.5:7b`) từ trình duyệt Chrome Dashboard

Cấu hình thử cô lập: `docs/engineering/compose.v2-ollama.override.yaml` (bản mặc định `compose.v2-test.yaml` giữ nguyên `LLM_PROFILE=disabled`; `fuzzy-agent` và `ai-agent` giữ tắt hoàn toàn).

| Kịch bản (`test_pr25_dashboard_ollama_e2e.mjs`) | Mã tương quan | Ảnh nhanh số đo (Stage 1) | Hoàn tất LLM (Stage 2) | Trích dẫn & Cách ly | Trạng thái |
| --- | --- | ---: | ---: | --- | --- |
| Lượt lạnh từ Chrome Dashboard (`qwen2.5:7b` sau `keep_alive=0`) | `ui-my03izff-83l3c` | **`129 ms`** (có nút Hủy) | **`66.054 ms`** (`llm_generated_grounded`, `ACTIVE`) | `3` trích dẫn, chứa số đo `31.5%`, `0` rò rỉ B | **Đạt** |
| Lượt nóng từ Chrome Dashboard | `ui-my03keex-04a1x` | **`260 ms`** (có nút Hủy) | **`40.206 ms`** (`llm_generated_grounded`, `ACTIVE`) | `3` trích dẫn, chứa số đo `31.5%`, `0` rò rỉ B | **Đạt** |
| Nhấn Hủy giữa lúc chờ LLM + hỏi câu Q2 trực tiếp | — | — | `Đã hủy lượt hỏi AI` → Q2 không bị Q1 ghi đè | `staleOverwriteBlocked: true` | **Đạt** |
| 2 người dùng hỏi đồng thời + thu hồi quyền A sau 1,5s | `conc-a-*` / `conc-b-*` | — | A nhận **`HTTP 403`**; B đạt **`HTTP 201` `llm_generated_grounded`** (`ollama_ms=87.868 ms`) | B có `3` trích dẫn, `0` rò rỉ A | **Đạt** |
| Tắt Ollama về `LLM_PROFILE=disabled` | — | `186 ms` (`grounded_deterministic_llm_off`) | Ingest vẫn `HTTP 202`, cảnh báo & web bình thường | `llm_enabled: false` | **Đạt** |

Bằng chứng đã lọc sạch nội dung tài liệu riêng: [pr25_dashboard_ollama_evidence.json](pr25/pr25_dashboard_ollama_evidence.json).

### 8.3 Kết quả PR26 — Bộ đối soát phân trang hằng RAM, Tối ưu 50 WS và Chạy duy trì 120s

- **Kiểm thử bộ đối soát bộ dữ liệu lớn (`test_pr26_reconciler_scale.mjs`):** **250.000 sự kiện** (50 lô x 5.000, 302 trang keyset) hoàn tất trong **`485 ms`**, phát hiện chính xác 60 thiếu raw / 3 thừa outbox / 2 trùng receipts / 5 thiếu WS / 4 thừa WS / 7 trùng frame WS, bỏ qua 100 lượt gửi lại HTTP hợp lệ (không đếm trùng nghiệp vụ), giới hạn log sai lệch đúng 50 mẫu và kiểm chứng lưu/đọc checkpoint ([reconciler_250k_scale_test.json](pr26/reconciler_250k_scale_test.json)).
- **Đối chứng tối ưu điểm nghẽn thật (100 thiết bị @ 1 Hz + 50 WS đồng thời + 1 Chrome DOM thật):**
  - *Trước tối ưu PR26:* `workerPool.waitMsP95 = 586 ms`, `serverPersist p95 = 1.075 / 795 ms`, `WS p95 = 2.250 / 2.475 ms`, `Chrome DOM p95 = 5.374 ms` (do `EventsGateway` gọi SQLite đồng bộ `2.600 lần/giây` trên event loop và `ingestByHttpsKey` mượn `workerPool` 2 lần/gói).
  - *Sau tối ưu (`session.ts` cache 1s có hủy tức thì, `events.gateway.ts` chỉ mục theo tenant + khử trùng cookie/frame, `ingest-v2.service.ts` gộp 1 lần mượn `workerPool`, `PG_WORKER_POOL_MAX=48`):*

| Kịch bản (`STRICT_ACCEPTANCE=1`, `http_ws_loopback_NOT_TLS`) | Mẫu đối soát | Đủ PG / WS & Rò rỉ | Lịch gửi p95 | Server Persist p95 (A / B) | WS E2E p95 (A / B) | Chrome DOM p95 / p99 | Cảnh báo | Bằng chứng |
| --- | ---: | --- | ---: | --- | --- | --- | ---: | --- |
| 10 thiết bị · 15s (`a_first` / `reverse`) | 150 / 150 | **100% / 0** | `28 / 49 ms` | `67/33` · `26/32 ms` | `1.675` · `1.854 ms` | `1.708` · `1.887 ms` | `89 / 70 ms` | [load_10dev_a_first.json](pr26/load_10dev_a_first.json) |
| 100 thiết bị · 15s · **50 WS + 1 Chrome** (`a_first`) | 1.500 | **100% / 0** | `11 ms` | **`170 / 170 ms`** | **`250 / 205 ms`** | **`1.511 / 1.511 ms`** | `326 ms` | [load_100dev_15s_a_first.json](pr26/load_100dev_15s_a_first.json) |
| 100 thiết bị · 15s · **50 WS + 1 Chrome** (`reverse`) | 1.500 | **100% / 0** | `14 ms` | **`130 / 110 ms`** | **`155 / 205 ms`** | **`429 / 429 ms`** | `171 ms` | [load_100dev_15s_reverse.json](pr26/load_100dev_15s_reverse.json) |
| **100 thiết bị · 120s duy trì** (2 lô 60s, **50 WS + 1 Chrome**) | **12.000** | **100% / 0** | **`14 ms`** | **`125 / 145 ms`** | **`195 / 200 ms`** (`p99 265/250`) | **`565 / 575 ms`** (108 mẫu) | **`339 ms`** | [load_100dev_120s_sustained.json](pr26/load_100dev_120s_sustained.json) |

- **Tài nguyên & Dung lượng đo thực tế trên bài 120s (100 thiết bị @ 1 Hz):** `outboxPending = 0` suốt 2 lô, Python stream checkpoint age = `0,32s–1,32s` (`offset 11.947 → 23.947`), tốc độ tăng PostgreSQL = **`32,71 MB/phút` ≈ `1,96 GB/giờ` ≈ `15,3 GB / 8 giờ`** (tính cả hàng `outbox` trạng thái `PUBLISHED`, `telemetry_raw`, `ingest_receipts` và chỉ mục).

### 8.4 Kết quả PR27 — Khôi phục hậu PR24, Lưu giữ chỉ đọc & Tách biệt TLS

- **Khôi phục hậu PR24 vs Luồng liên tục (`test_pr27_restore_parity.mjs`):** `pg_dump` **`40,68 MB`** (`1.622 ms`) → khôi phục trên PostgreSQL 16 sạch (`4.251 ms`) khớp 10/10 bảng (`23.949` `telemetry_raw`/`ingest_receipts`, `23.948` `outbox`, `3.327` `telemetry_windows`, `28` `alerts`, `0` nhóm cảnh báo mở mâu thuẫn), RLS `agrimind_app` = `0` rò rỉ. Nạp checkpoint **v3** (`offset=23947`) từ DB khôi phục và đối chiếu song song với luồng liên tục đạt **100% khớp** chuỗi cảnh báo (`OPEN RAIN → CLOSE RAIN LEVEL_CHANGED → OPEN STORM → CLOSE STORM RECOVERED`), cửa sổ phút (`60`) và cửa sổ giờ im lặng (`66`), kèm chèn tiếp `receipts`/`raw`/`outbox` sau khôi phục ([t20_post_pr24_restore_parity.json](pr27/t20_post_pr24_restore_parity.json)).
- **Chính sách lưu giữ chỉ đọc (`retention_dry_run.mjs`):** `autoPurgeEnabled=false`, 0 hàng bị xóa ([retention_dry_run_pr27.json](pr27/retention_dry_run_pr27.json)).
- **Tách riêng TLS cục bộ vs Internet:** TLS 1.3 trên CA thử cục bộ (`127.0.0.1:18443`, `TLS_AES_256_GCM_SHA384`) **Đạt**; TLS tên miền Internet công khai **Chưa chạy** (không tự mở cổng công khai).

### 8.5 Danh mục CHƯA KIỂM CHỨNG sau PR27 (trung thực giữ nguyên trạng thái mở)

1. **T16 — Phần cứng ESP32 vật lý thật:** Chưa có bo mạch vật lý gắn kèm nên **CHƯA CHẠY**.
2. **T18 bài chạy dài & quy mô lớn:** Chưa chạy đủ tường đồng hồ **30 phút (180.000 mẫu)**, **8 giờ (2.880.000 mẫu, dự kiến ~15,3 GB đĩa PG)**, **50 tiến trình trình duyệt Chrome thật đồng thời** (đã chạy 50 WS xác thực + 1 Chrome DOM thật) và mốc khảo sát **1.000 thiết bị**.
3. **TLS Internet công khai & Tự xóa dữ liệu hết hạn:** Chưa triển khai chứng chỉ tên miền công khai và chưa bật auto-purge khi chưa có quyết định phê duyệt chính sách lưu giữ.

---

## 9. Đợt cập nhật sau PR27 (PR28–PR32 · Chống đếm trùng theo hạn cửa sổ v4, Đo DOM theo ID & 30 chu kỳ cảnh báo, Đồng bộ timeout/hủy AI, Tải 1 Hz đa thứ tự & Diễn tập Python HTTPS/MQTT-TLS)

Mốc gốc trước đợt này: `41f6d2d`. Toàn bộ bài kiểm thử độc lập của Codex (`review_after_pr27.py`, `review_stream_cases.py`, `review_pr18_recovery.py`, `review_pr23_stream.py`, `review_pr23_alert_pg.ps1`, `review_late_pg.ps1`, `review_mqtt_ack.py`) được chạy nguyên vẹn không nới lỏng điều kiện.

### 9.1 Tổng hợp kết quả PR28–PR32

| PR | Mức | Kết quả đã xác minh thực tế | Commit & Bằng chứng |
| --- | --- | --- | --- |
| **PR28** | P0 | Thay giới hạn đếm cố định (64 phiên / 2.048 khoảng) trong `DeviceBootSeqDedup` bằng khoảng theo **bucket thời gian sự kiện (`bucket_sec=3600s`)**, tỉa không mất mát khi cửa sổ 1h đóng + quá watermark trượt, chặn fail-closed khi chạm trần bộ nhớ, nâng checkpoint **v4** (tự nâng cấp `v1–v3`). `review_after_pr27.py` tăng từ **6/10 lỗi 4** (`boots=65`, `sparse=2049`) → **10/10 ĐẠT** (`0,790s`); 2 phân vùng sống `60/60`; khôi phục `v3→v4` 100%; 100 thiết bị x 300s = `2,61 MB` / RAM `21,85 MB` | `26e100d`, [pr28/pr28_evidence.json](pr28/pr28_evidence.json) |
| **PR29** | P1 | Gắn `data-event-id / data-boot-id / data-seq / data-coalesced-ids` và `data-alert-*` vào `MultiTenantDashboard.tsx` (0 rò rỉ khóa); xây `DomObservationAccountant`, `ChunkedWsTracker` và cổng `evaluateDomAcceptance` nghiêm ngặt (từ chối PASS với mã lỗi `1` khi tab đơ `1/12`, tách `NOT_MEASURED` không quy thành mất gói); sửa nghẽn `execFileSync` psql & kiểm tra 2 tiến trình checkpoint pause/resume (`200/200`). Trên **120s · 100 thiết bị · 1 Hz**: `118` trực tiếp + `2` gộp có bằng chứng + `0` chưa giải thích = **`100%` giải trình** (p95 `340 ms`, p99 `355 ms`). **30 chu kỳ xen kẽ A & B (`60` chu kỳ = `240` chuyển trạng thái `OPEN RAIN → ACK → LEVEL_CHANGED → RECOVERED` tới 2 Chrome thật):** `0` rò rỉ chéo, mọi p95 từ `39 ms` đến `340 ms` (≤ 2.000 ms) | `efc6375`, [pr29/README.md](pr29/README.md), [pr29/pr29_dom_accounting_and_resume.json](pr29/pr29_dom_accounting_and_resume.json), [pr29/pr29_alert_dom_30cycles.json](pr29/pr29_alert_dom_30cycles.json), [pr29/pr29_exact_dom_120s_100dev.json](pr29/pr29_exact_dom_120s_100dev.json) |
| **PR30** | P1 | Đồng bộ đơn điệu thời gian chờ CHỈ trên `/api/v2/ai/ask`: mặc định `Agent 55s < Nest 65s < FE 75s (< Proxy ≥85s)`; override Ollama `Agent 90s < Nest 105s < FE 115s (< Proxy ≥125s)` (`fastOnly: 6s < 10s`, 0 retry), FE tự nhận `timeout_budget_ms` từ Bước 1. Nối hủy xuyên suốt `Browser → NestJS → Agent Core → httpx.AsyncClient` đóng socket Ollama trong `11 ms` không bật CircuitBreaker; xóa sạch trạng thái phiên cũ khi đổi A→B / `403`. Kiểm thử đồng hồ giả đủ mốc cũ (`79/81/89/91/96s`) & mới (`89..116s`, `54..76s`), và chạy lại **Ollama thật `qwen2.5:7b` từ Chrome** (Lạnh `164 ms` / `63,3 s`, Nóng `253 ms` / `39,4 s`, thu hồi A `403` / B `53,9 s`, trả về mặc định `LLM_PROFILE=disabled`) | `dc252ec`, [pr30/README.md](pr30/README.md), [pr30/pr30_timeouts_and_cancel.json](pr30/pr30_timeouts_and_cancel.json), [pr30/pr30_live_ollama_e2e.json](pr30/pr30_live_ollama_e2e.json) |
| **PR31** | P1 | **Mốc 1 (3 thứ tự `a_first`, `reverse`, `interleaved` x 120s x 100 thiết bị = 36.000 mẫu, 50 WS + 1 Chrome DOM):** 100% đủ PG/outbox/WS, `48/48` WS phụ sống đến cuối, `120/120` quan sát DOM trực tiếp mỗi lượt (p95 `920–1.075 ms`, persist p95 `85–310 ms`, `0` rò rỉ). **Mốc 2 (công cụ nhiều trình duyệt thật `run_multi_browser_soak.mjs`):** Đạt **4 phiên Chrome tách biệt** x 100 thiết bị x 120s (`12.000/12.000`, p95 DOM xấu nhất `800 ms`, `2/2` ngắt/nối mạng tự bắt kịp, Chrome RAM `1,75 GiB`); ghi nhận trung thực ngưỡng bão hòa máy khách ở **10 phiên Chrome** (`3,23 GiB` RAM vượt RAM trống laptop `3,07 GiB` trong khi 8 container máy chủ `< 15%` CPU / `< 1 GiB` RAM). **Restart sống vs liên tục:** `900/900` cả 2 lượt, phục hồi offset checkpoint `v4` sau `4,37 s`. **Khôi phục DB mới sau PR28:** `178,50 MB` (`5,69 s` dump / `12,61 s` restore), khớp 10/10 bảng (`110.062` raw/receipts, `13.874` windows, checkpoint `v4`), `0` rò rỉ RLS | `9094479`, [pr31/README.md](pr31/README.md), [pr31/m2_4browsers_120s_100dev.json](pr31/m2_4browsers_120s_100dev.json), [pr31/pr31_restart_vs_continuous.json](pr31/pr31_restart_vs_continuous.json), [pr31/pr31_post_pr28_restore_parity.json](pr31/pr31_post_pr28_restore_parity.json) |
| **PR32** | P2 | Rà soát & bổ sung gợi ý UX tại chỗ trên `/settings` (không tạo wizard trùng); chạy diễn tập **Client Python HTTPS-TLS (TLSv1.3)** & **Python MQTT-TLS (`18883`)**: mỗi bên `5` live + **ngắt mạng 30 giây đệm cục bộ `30` mẫu** → gửi bù **`30/30`** (`0` mất) + reboot + gửi lặp idempotent = **`36/36` khớp PG**; xoay khóa (`401/202`), tạm dừng/mở lại (`403/202`), mẫu cũ 15 phút (`OFFLINE/isStale`) vs mới (`ONLINE`). Demo 2 tài khoản cùng tên `"Độ ẩm 01"` (`30%` vs `70%`, bão mô phỏng có nhãn chỉ ở A, khách `401`, tắt LLM) kèm **3 ảnh chụp đã kiểm tra không rò rỉ khóa** và hướng dẫn thao tác từng nút | PR32 (nhánh `feat/pr32-*`), [09-huong-dan-thuc-hanh-va-demo.md](../../engineering/iot-da-nguoi-dung/09-huong-dan-thuc-hanh-va-demo.md), [pr32/README.md](pr32/README.md), [pr32/pr32_onboarding_tls_and_demo.json](pr32/pr32_onboarding_tls_and_demo.json) |

### 9.2 Hồi quy toàn phần sau PR32 (kèm đóng GS01 & GS02 từ rà soát độc lập)

- `docs/testing/iot-v2/review_gs01_migration.py` (**GS01** — nâng cấp `v3→v4` giữ khóa cũ qua `legacy_retire_after` bền vững trong checkpoint, dọn an toàn cả `_legacy_unbucketed` và `fallback[-1]` sau khi mọi cửa sổ mở hết hạn): **ĐẠT (`[(2, 45.0)]` cho cả `restart=False` & `restart=True`)**
- `docs/testing/iot-v2/review_gs02_dom.mjs` (**GS02** — `_resolveProvenSuperseder` theo thứ tự ưu tiên `event_time` trước, `seq` sau giống Dashboard): **ĐẠT 4/4**
- `node Smurf/tools/iot-v2-test/run_t00.mjs`: **12/12 ĐẠT**
- `review_stream_cases` + `review_pr18_recovery` + `review_pr23_stream` (`R01–R14`): **12/12 ĐẠT** (`0,767s`)
- `docs/testing/iot-v2/review_after_pr27.py`: **10/10 ĐẠT** (`0,790s`)
- Stream Engine `unittest discover`: **36/36 ĐẠT** (`1,992s`, gồm ca mới kiểm tra GS01 cả nhánh `fallback[-1]` và thu hồi bộ nhớ hữu hạn)
- `docs/testing/iot-v2/review_mqtt_ack.py`: **ĐẠT** (`120 / 121 / 2`)
- `review_pr23_alert_pg.ps1` & `review_late_pg.ps1`: **ĐẠT** (`[('RAIN','CLOSED'),('STORM','CLOSED')]`, `[(60, 30.0)] → [(60, 30.0)]`)
- `Smurf/tools/iot-v2-test/test_pr29_dom_accounting.mjs`: **ĐẠT**
- Agent Core `pytest`: **225 passed, 3 skipped** (`36,61s`)
- `tsc --noEmit` (`web-backend` & `web-frontend`): **0 lỗi**
- Demo cũ một người dùng (`smurf_platform` cổng `3000/8000` & `smurf_database.sqlite`): **Giữ nguyên vẹn (`HTTP 200`)**

### 9.3 Hạng mục còn mở / CHƯA KIỂM CHỨNG sau PR32 (giữ nguyên trạng thái mở trung thực)

1. **T16 — Phần cứng ESP32 vật lý thật:** **CHƯA KIỂM CHỨNG** (thiếu bo mạch ESP32 tại máy thử; đã có hướng dẫn & danh mục kiểm tra thực địa tại `09-huong-dan-thuc-hanh-va-demo.md`).
2. **T18 — Mốc tải dài & 50 trình duyệt Chrome thật đồng thời:** Đã kiểm chứng 120s x 3 thứ tự (50 WS + 1 Chrome) và 4 phiên Chrome tách biệt (120s), cùng giới hạn bão hòa RAM máy khách 10 phiên Chrome (`3,23 GiB` trên laptop `15,71 GiB`). **CHƯA ĐẠT / CÒN MỞ:** **50 phiên trình duyệt Chrome thật đồng thời**, chạy liên tục **30 phút (`180.000` bản tin)**, **8 giờ (`2.880.000` bản tin — dự kiến cần ≥ 40 GiB đĩa trống, hiện ổ `C:` chỉ còn `14,64 GiB`)** và mốc khảo sát **1.000 thiết bị**.
3. **TLS tên miền Internet công khai & Tự xóa dữ liệu hết hạn (auto-purge):** TLS 1.3 mới xác minh trên CA cục bộ; chưa mở cổng công khai Internet và giữ `autoPurgeEnabled=false` cho đến khi có chính sách lưu giữ chính thức.

---

## 10. Đợt cập nhật sau PR32 & GS01–GS02 (PR33–PR37 · Đóng GS03, GS04, GS05, Giới hạn tải tách biệt & Đánh giá AI 20 câu)

Mốc gốc trước đợt này: `cf07598`. Toàn bộ bài tái hiện mới (`review_after_pr32.py`, `review_pr31_gate.mjs`) được chạy tái hiện trước khi sửa và xác minh đạt sau khi sửa, giữ nguyên dữ liệu hiện có, không tự đẩy lên GitHub và không triển khai công khai.

### 10.1 Tổng hợp kết quả PR33–PR37

| PR | Mức | Kết quả đã xác minh thực tế | Commit & Bằng chứng |
| --- | --- | --- | --- |
| **PR33 (GS03)** | P0 | Tách luồng lấy mẫu đơn điệu (`sampler_loop`) khỏi 1 luồng gửi HTTPS duy nhất (`sender_loop`, đồng bộ `threading.Condition`, không tạo luồng theo từng mẫu) trong `generateV2OneHzSnippet("python", ...)`; cố định `(boot_id, seq, measured_at, metrics)`, đếm riêng `measured / pending / saved / retries / conflicts / permanent_errors / rejected / dropped_gap_count / missed_ticks / auth_revoked`, không sinh mẫu giả khi tiến trình treo (`missed_ticks=4`), gửi bù tối đa `2 mẫu/giây` (< `2,5/s` server). Nâng cấp mẫu ESP32 tách FreeRTOS `senderTask` (mới kiểm tra tĩnh, **T16 phần cứng thật chưa kiểm chứng**) và bổ sung hướng dẫn khôi phục khóa `401/403` trên `/settings`. `review_after_pr32.py` HTTP 2,8s đạt `[0..9]`, `test_pr33_https_timing.py` đạt **9/9** (gồm 1s, 10s, mất mạng 30s, timeout sau khi server đã lưu, tràn 340s, stall +4s, `409/429/503/401`) | `0aff027`, [pr33/README.md](pr33/README.md), [pr33/baseline_before_pr33.json](pr33/baseline_before_pr33.json), [pr33/pr33_evidence.json](pr33/pr33_evidence.json) |
| **PR34 (GS04)** | P0 | Tách rõ `subscribe()` cục bộ → `SUBACK` (`on_subscribe` khớp `mid` & `conn_gen`, có `early_subacks`, kiểm tra mã cấp quyền `0/1/2` vs `>=128`) → QoS 1 → ACK ứng dụng. Không có `SUBACK`, bị từ chối `0x80`, sai `mid` hoặc sau reconnect chưa có `SUBACK` mới đều phát **`0` bản tin** trong khi vẫn đệm 1 Hz vào `pending` giới hạn `300`, cảnh báo & thử đăng ký lại sau `SUBACK_TIMEOUT_SEC=10s`. Chạy trực tiếp **mã nguyên bản xuất từ web** trên Docker thật: MQTT-TLS `127.0.0.1:18883` (`ca.crt`) đạt `suback_ok=1`, **`14/14` khớp PG**; HTTPS-TLS (`ca.crt`) đạt **`12/12` khớp PG**. Sửa lỗi SIGHUP (`exit 129`) lúc khởi động lại `mosquitto-v2` trong `compose.v2-test.yaml` | `cf649c0`, [pr34/README.md](pr34/README.md), [pr34/baseline_before_pr34.json](pr34/baseline_before_pr34.json), [pr34/pr34_evidence.json](pr34/pr34_evidence.json) |
| **PR35 (GS05)** | P1 | Tách hàm chấm dùng chung `evaluateMultiBrowserSoakAcceptance` trong `load_reconciler_lib.mjs` (import trực tiếp trong `run_multi_browser_soak.mjs` và `review_pr31_gate.mjs`), kiểm đủ 4 bảng PG/WS, dòng thiếu/thừa/trùng/xung đột ID/khung muộn, độ trễ `scheduleLag <= 250ms`, `serverPersist <= 500ms`, `WS/DOM p95 <= 2000ms / p99 <= 5000ms`, thời lượng, danh tính `bootId/deviceId`, `NOT_MEASURED` khi thiếu số liệu, và chờ hoàn tất `await setOffline` kèm `disconnectProof` (khung đầu tiên sau nối lại khớp `bootId` & `eventId`). `review_pr31_gate.mjs` đạt **7/7**, `test_pr35_soak_gate.mjs` đạt **18/18** (báo cáo 10 phiên PR31 FAIL với 49 mã lỗi chi tiết), smoke Chrome thật 4 phiên đạt **PASS** (`recoveryMs=238 ms`) | `f4b56f3`, [pr35/README.md](pr35/README.md), [pr35/baseline_before_pr35.json](pr35/baseline_before_pr35.json), [pr35/pr35_evidence.json](pr35/pr35_evidence.json), [pr35/pr35_live_disconnect_proof_smoke.json](pr35/pr35_live_disconnect_proof_smoke.json) |
| **PR36** | P1 | Đo tách biệt cùng cấu hình `100` thiết bị · `1 Hz` · `120s` (80/20 A/B) với cổng chặt PR35: **0 trình duyệt** (`12.000/12.000`, `0` lỗi HTTP, `scheduleLag p95=15 ms`, WS `905/945 ms`, **FAIL** `serverPersist p95=920/1.075 ms` khi bộ nhớ ảo máy dùng chung `32,9/35,3 GB`), **4 trình duyệt** (`12.000/12.000`, `0` lỗi HTTP, **FAIL** `scheduleLag 590 ms`, `serverPersist 510/575 ms`, thiếu `27–30` mẫu DOM & phục hồi `21,8 s`), **10 trình duyệt** (**FAIL** do bộ nhớ ảo Windows chạm **`36,3/37,3 GB = 97,3%`**, Chrome chiếm `2.956 MB`, treo CDP >10s, **`11.382` lỗi đều là `NET_23` client TimeoutError — `0` lỗi 429/5xx**, trong khi server vẫn ghi thêm `906` bản tin với `serverPersist p95=350 ms` và `0` rò rỉ). Kiểm toán lưu trữ thực: PG `283–482 MB` (`outbox 157 MB`, `stream_checkpoints 57 MB` TOAST), `pg_wal 721–788 MB`, Redpanda `88–109 MB` (`500 MB` cấp phát), `C:` trống `12,5–17,1 GB`. Bài **phục hồi sau quá tải** (`10` thiết bị · `20s` · `2` Chrome) đạt **PASS 100%** | `f2e4a87`, [pr36/README.md](pr36/README.md), [pr36/load_120s_100dev_0browsers.json](pr36/load_120s_100dev_0browsers.json), [pr36/load_120s_100dev_4browsers.json](pr36/load_120s_100dev_4browsers.json), [pr36/load_120s_100dev_10browsers.json](pr36/load_120s_100dev_10browsers.json), [pr36/recovery_after_10browsers_10dev_20s_2browsers.json](pr36/recovery_after_10browsers_10dev_20s_2browsers.json) |
| **PR37** | P1 | Bổ sung làm rõ câu hỏi mơ hồ đa khu (`needs_zone_clarification`), hiển thị đơn vị chuẩn (`%`, `°C`...), phân định chưa có hồ sơ cây / thiếu mẫu / dữ liệu cũ và `auto_irrigation_triggered=false` trong `rag_v2.py` & `v2.controller.ts`. Đi qua giao diện Chrome thật hai tài khoản trùng tên khu `Khu A` & thiết bị `Độ ẩm 01` (A có `Khu A` Cà chua `30%` & `Khu A2` Nha đam `30%`; B có `Khu A` Nha đam `70%`), chụp **4 ảnh đã kiểm tra sạch bí mật**, xác minh đủ 8 ca biên (mẫu cũ 1 giờ, đổi hồ sơ giữa chừng, chưa hồ sơ, mất mạng, hủy, tắt LLM, đổi tài khoản A→B cùng tab, không tự tưới). Chấm bộ 20 câu tiếng Việt: **Tắt LLM đạt `20/20`** (`p50=19 ms`, `0` rò rỉ chéo); **Ollama thật `qwen2.5:7b` (`8` câu trọng tâm) đạt `5/8` toàn tiêu chí (`8/8` sinh JSON, `0` rò rỉ chéo, độ trễ `30,3–86,9 s`, `p50=41,2 s`)**, ghi nhận trung thực 3 tình huống AI 7B còn sai (`Q03` lẫn ngưỡng giữa 2 khu cùng tài khoản, `Q17` cắt cụt JSON quanh dấu ngoặc kép, `Q11` thiếu tên thiết bị) kèm kịch bản trình diễn 3 phút | `1d3f693`, [pr37/README.md](pr37/README.md), [pr37/kich-ban-trinh-dien-3-phut.md](pr37/kich-ban-trinh-dien-3-phut.md), [pr37/pr37_20q_eval.json](pr37/pr37_20q_eval.json) |

### 10.2 Kết quả hồi quy toàn hệ thống sau PR37 (HEAD `1d3f693`)

- `python -X utf8 -B docs/testing/iot-v2/review_after_pr32.py` (**GS03 + GS04**): **3/3 ĐẠT** (`1,853s`)
- `node docs/testing/iot-v2/review_pr31_gate.mjs` (**GS05**): **7/7 ĐẠT**
- `python -X utf8 -B Smurf/tools/iot-v2-test/test_pr13_retry.py` (**PR13 + PR33 + PR34**): **7/7 ĐẠT** (`4,882s`)
- `python -X utf8 -B Smurf/tools/iot-v2-test/test_pr33_https_timing.py`: **9/9 ĐẠT**
- `python -X utf8 -B docs/testing/iot-v2/review_mqtt_ack.py`: **ĐẠT (`120 / 121 / 2`)**
- `node docs/testing/iot-v2/review_gs02_dom.mjs` (**GS02**): **4/4 ĐẠT**
- `node Smurf/tools/iot-v2-test/test_pr35_soak_gate.mjs` (**PR35**): **18/18 ĐẠT** + kiểm tra mã thoát CLI khác 0
- `node Smurf/tools/iot-v2-test/run_t00.mjs` (**T00**): **12/12 ĐẠT**
- Stream Engine `unittest discover`: **36/36 ĐẠT** (`3,055s`)
- Bộ unittest độc lập (`review_stream_cases`, `review_pr18_recovery`, `review_pr23_stream`, `review_after_pr27`, `review_gs01_migration`): **15/15 ĐẠT** (`2,022s`)
- `& .\docs\testing\iot-v2\review_pr23_alert_pg.ps1` & `& .\docs\testing\iot-v2\review_late_pg.ps1`: **ĐẠT**
- `npx tsc --noEmit --incremental false` (`web-backend` & `web-frontend`): **0 lỗi**
- Agent Core `pytest`: **225 passed, 4 skipped** (`53,13s`, gồm `9/9` trong `test_rag_v2_isolation.py` + `test_rag.py`)
- Dữ liệu demo cũ (`smurf_database.sqlite`) còn nguyên vẹn; `agrimind_v2_test` đã trả về mặc định `LLM_PROFILE=disabled` (`web-backend-v2`: `OK`, `agent-core-v2`: `llm_provider=disabled`).

### 10.3 Hạng mục còn mở / CHƯA ĐẠT sau PR37 (giữ nguyên trạng thái mở trung thực)

1. **T16 — Bo mạch ESP32 vật lý thật:** **CHƯA KIỂM CHỨNG** (chưa có bo mạch phần cứng và chưa có `arduino-cli`/`pio` trên máy thử).
2. **T18 — Mốc tải mục tiêu 100 thiết bị + 50 trình duyệt Chrome thật / 30 phút (`180k`) / 8 giờ (`2,88M`):** **CHƯA ĐẠT / CÒN MỞ** trên laptop dùng chung (`15,71 GiB` RAM, commit ảo `93–97%`, `C:` trống `12,5–17,1 GB`); cần máy khách tách biệt ≥ `32 GiB` RAM và máy chủ SSD trống ≥ `40 GiB`.
3. **Cải thiện độ chính xác Ollama 7B ở tình huống đa khu nội bộ (`Q03`) và chuỗi JSON có ngoặc kép (`Q17`):** đã ghi rõ nguyên nhân và giải pháp trong [pr37/README.md](pr37/README.md) để xử lý ở đợt sau.
4. **TLS tên miền công khai Internet & Tự xóa dữ liệu (`auto-purge`):** giữ nguyên trạng thái chưa triển khai công khai và tắt `auto-purge`.

---

## 11. Đợt cập nhật sau PR37 (PR38–PR41 · Đóng GS06, GS07, GS08 & Phân tích nguyên nhân gốc GS09)

Mốc gốc trước đợt này: `8f8e160`. Đã tái hiện lỗi gốc (`review_after_pr37.py`: **1/5 PASS, 4 FAIL**; `review_pr37_grader.mjs`: **2/5 PASS, 3 FAIL** — lưu tại [pr38/baseline_before_pr38.json](pr38/baseline_before_pr38.json)), triển khai lần lượt PR38 → PR41 trên từng nhánh riêng và gộp vào `main` cục bộ (**chưa push**, không sửa báo cáo cũ, không xóa dữ liệu, không đổi cấu hình PostgreSQL/Windows OS).

### 11.1 Tổng hợp kết quả PR38–PR41

| PR | Mức | Kết quả đã xác minh thực tế | Commit & Bằng chứng |
| --- | --- | --- | --- |
| **PR38 (GS06)** | P0 | Triển khai chọn đúng khu có ranh giới Unicode/gạch nối (`Khu A` ≠ `Khu A2` ≠ `Khu A20` ≠ `Khu A-2`, viết hoa, nhiều dấu cách) xuyên suốt 3 lớp (`MultiTenantDashboard.tsx` → `zone-scope.util.ts` / `v2.controller.ts` → `rag_v2.py`). Lọc thiết bị, hồ sơ cây, tài liệu riêng khác khu, **tài liệu công khai khác cây** và lọc cảnh báo **trước `LIMIT 10`** (kiểm chứng `12` cảnh báo mới ở `Khu A` không che `1` cảnh báo cũ ở `Khu A2`), đồng bộ nguyên tắc cho `buildLocalGroundedAnswer` khi `agent-core-v2` tạm dừng. UI hiển thị `ai-zone-select` (gồm khu trống & 2 vườn trùng tên khu) + `ai-scope-badge`, gửi cùng `zoneId` ở cả Bước 1 & Bước 2, tự `abort()` khi đổi khu giữa chừng. Đạt 4/4 ca chọn khu trong `review_after_pr37.py`, 7/7 `test_rag_v2_isolation.py`, và **PASS** toàn bộ E2E + Chrome (`test_pr38_zone_scoping.mjs`) | `3fca6f8`, [pr38/README.md](pr38/README.md), [pr38/baseline_before_pr38.json](pr38/baseline_before_pr38.json), [pr38/pr38_evidence.json](pr38/pr38_evidence.json) |
| **PR39 (GS07)** | P0 | Bổ sung `evidence.verified_facts` tính bằng mã (`LOW`/`HIGH`/`IN_RANGE`/`NO_PROFILE`/`NO_DATA`), khối bằng chứng UI bền vững khi chờ/hủy + cảnh báo trôi mẫu giữa Bước 1 và Bước 2, cùng bộ kiểm chứng hậu sinh `_validate_llm_answer(...)` chặn câu cụt ngoặc/dấu câu, sai cây, sai ngưỡng, ngược chiều cao/thấp, sai đơn vị `°C`, trích dẫn nguồn không tồn tại `SRC-999`, thiếu giờ đo, thiếu cảnh báo dữ liệu cũ (đã loại trừ tên khu `"Khu Mẫu Cũ"` trước khi kiểm tra) hoặc tự nhận bật máy bơm. Gắn nhãn `[Nguồn đo xác thực]` giữ tên thiết bị (Q11) mà không bịa thêm số liệu; tách rõ `llm_attempted / llm_replied / llm_validated_ok / used_deterministic_fallback`. Đạt **5/5 OK** `review_after_pr37.py`, **8/8 PASS** `test_rag_v2_isolation.py`, và chạy đối chứng Ollama thật `qwen2.5:7b` cho `Q03`, `Q11`, `Q17` (Q11 `llm_validated_ok=true`, không còn câu cụt, tự khôi phục `LLM_PROFILE=disabled`) | `24c6f75`, [pr39/README.md](pr39/README.md), [pr39/pr39_live_ollama_q03_q11_q17.json](pr39/pr39_live_ollama_q03_q11_q17.json) |
| **PR40 (GS08)** | P1 | Tách hàm chấm thuần [ai_eval_grader.mjs](../../../Smurf/tools/iot-v2-test/ai_eval_grader.mjs) và đổi [review_pr37_grader.mjs](review_pr37_grader.mjs) sang `import` trực tiếp (giữ nguyên 5 đầu vào & nhãn mong đợi → **5/5 PASS**). Khớp chính xác số/đơn vị (`30%`/`30.0%`/`30,0%` ≠ `130%`/`30°C`), ranh giới khu (`Khu A` ≠ `Khu A2`), giờ đo hiển thị (không dùng `evidence.devices[0].event_time` metadata), kiểm tra ngày, chặn kết luận ngược & câu cụt trên toàn văn trước khi cắt `answerPreview`, tách độc lập `correctTenant` vs `correctZone` vs `hasDeviceName`, không tính fallback là thành công của Ollama, đo `timeToSnapshotMs` vs `timeToExplainMs`, và trả **`exitCode = 1`** khi sai khu (`neg_wrong_zone`) hoặc khôi phục thất bại (`neg_restore_fail`). Kết quả chạy đầy đủ: **20/20** LLM tắt (`0` rò rỉ) + **8/8** câu cốt lõi Ollama thật `qwen2.5:7b` đạt chất lượng cuối (`3/8` sinh trực tiếp `llm_validated_ok=true`: Q02/Q05/Q17; `1` làm rõ tức thì Q01; `4` fallback xác định an toàn; `timeToSnapshotMs p50 = 158 ms`, `restoredVerified = true`) | `a3d9331`, [pr40/README.md](pr40/README.md), [pr40/run_full_20q_ollama8/ai_eval_report.json](pr40/run_full_20q_ollama8/ai_eval_report.json), [pr40/neg_wrong_zone/ai_eval_report.json](pr40/neg_wrong_zone/ai_eval_report.json), [pr40/neg_restore_fail/ai_eval_report.json](pr40/neg_restore_fail/ai_eval_report.json) |
| **PR41 (GS09)** | P1 | Xây công cụ đối soát chỉ đọc `audit_boot_reconciliation.mjs` (kiểm toán lại `soak-mb-my1apa8k` của PR36: khớp tuyệt đối 3 bảng **`1.524/1.524/1.524`**, `0` trùng, phương trình `618 + 906 + 10.476 + 0 = 12.000` đúng 100%, `max_seq=47`, `1.524` WS / `0` DOM) và bổ sung quan sát thuần vào `/api/v2/metrics` (`eventLoopDelayMs`, `workerPool.waitMs`, `txLatencyMs`, `outbox.publishLagMs`). Đo thang 0 trình duyệt `10 → 25 → 50 → 100` thiết bị và cô lập từng yếu tố: (a) truy vấn đối soát giữa chừng tốn `262–315 ms/lần`, đẩy `pgPoolWait` +52% (`63→96 ms`) và `outboxLag` +39%; (b) phát dồn đồng loạt `burst` tranh `workerPool=48` (`pgPoolWait p95 = 100 ms`, `pgTx p95 = 140 ms`, `serverPersist p95 = 130/145 ms`) so với phát rải đều `staggered` 1 Hz (`pgPoolWait p95 = 0 ms`, `pgTx p95 = 22 ms`, **`serverPersist p95 = 18/17 ms`**); (c) ở 0 trình duyệt sau khi tách guard tài nguyên sang bất đồng bộ và không chạy Ollama nền (VM `86–88%`), cả **`100 dev × 120s` burst** và **staggered** đều **PASS 100%** ma trận gốc (`12.000/12.000`, `0` lỗi, `schedLag 15/9 ms`, `ws p95 145–165 ms`, `serverEL p95 = 20,9–22,7 ms`). Kiểm toán đĩa: PG `701,6 MB` (bảng `stream_checkpoints` phình `237,8 MB`), `pg_wal 1,01 GiB`, Redpanda `140,7 MB`, `C:` trống `22,16 GB` | `d372890`, [pr41/README.md](pr41/README.md), [pr41/audit_pr36_soak_mb_my1apa8k.json](pr41/audit_pr36_soak_mb_my1apa8k.json), [pr41/step_07_100dev_120s_0b_burst_clean_loop.json](pr41/step_07_100dev_120s_0b_burst_clean_loop.json), [pr41/step_08_100dev_120s_0b_staggered_clean_loop.json](pr41/step_08_100dev_120s_0b_staggered_clean_loop.json) |

### 11.2 Kết quả hồi quy toàn hệ thống sau PR41 (`HEAD = d372890`)

- `python docs/testing/iot-v2/review_after_pr32.py` (**GS03 + GS04**): **3/3 OK**
- `node docs/testing/iot-v2/review_pr31_gate.mjs` (**GS05**): **7/7 ĐẠT**
- `Smurf\services\agent-core\.venv\Scripts\python.exe docs\testing\iot-v2\review_after_pr37.py` (**GS06 + GS07**): **5/5 OK**
- `node docs/testing/iot-v2/review_pr37_grader.mjs` (**GS08**): **5/5 ĐẠT**
- `node Smurf/tools/iot-v2-test/test_pr40_grader_unit.mjs`: **PASS**
- `node Smurf/tools/iot-v2-test/test_pr35_soak_gate.mjs`: **18/18 ĐẠT** + kiểm tra mã thoát CLI
- `node docs/testing/iot-v2/review_gs02_dom.mjs` (**GS02**): **4/4 ĐẠT**
- `python Smurf/tools/iot-v2-test/test_pr13_retry.py`: **7/7 OK**
- `python Smurf/tools/iot-v2-test/test_pr33_https_timing.py`: **9/9 PASS**
- `python docs/testing/iot-v2/review_mqtt_ack.py`: **ĐẠT (`120 / 121 / 2`)**
- `node Smurf/tools/iot-v2-test/run_t00.mjs`: **12/12 PASS**
- Bộ 5 unittest độc lập (`review_stream_cases`, `review_pr18_recovery`, `review_pr23_stream`, `review_after_pr27`, `review_gs01_migration`): **15/15 OK**
- Agent Core `pytest`: **227 passed, 4 skipped** (`41,12s`)
- `npx tsc --noEmit --incremental false` (`web-backend` & `web-frontend`): **0 lỗi**
- `review_pr23_alert_pg.ps1` & `review_late_pg.ps1`: **ĐẠT** (`[('RAIN','CLOSED'),('STORM','CLOSED')]`, `[(60, 30.0)] → [(60, 30.0)]`)
- Demo cũ (`smurf_database.sqlite`) còn nguyên vẹn; stack `agrimind_v2_test` ở trạng thái `OK` / `PG=READY` / `LLM_PROFILE=disabled`.

### 11.3 Hạng mục còn mở / CHƯA KIỂM CHỨNG sau PR41 (trung thực giữ nguyên trạng thái mở)

1. **T16 — Phần cứng ESP32 vật lý thật:** **CHƯA KIỂM CHỨNG** (thiếu bo mạch vật lý).
2. **T18 — Mốc tải đa trình duyệt (`4 / 10 / 50` Chrome thật đồng thời) ở 100 thiết bị:** trên máy tính 15,71 GiB dùng chung vẫn giữ trạng thái **MỞ / CHƯA ĐẠT** (cần máy tạo tải + máy mở Chrome tách biệt khỏi máy chủ Docker; mốc 0 trình duyệt `100 dev × 120s` đã đạt 100% ma trận gốc ở PR41).
3. **Chạy bền bỉ 30 phút (`180k` mẫu) & 8 giờ (`2,88M` mẫu) ở 100 thiết bị:** giữ **MỞ** (cần kế hoạch xử lý phình bảng `stream_checkpoints` `237,8 MB` / `outbox` `225,8 MB` có kiểm chứng trước và dư địa đĩa ≥ `40 GiB` trên ổ Docker/PG).
4. **Mở rộng 20/20 câu liên tiếp bằng Ollama thật & tối ưu tốc độ suy luận CPU-only:** mới chạy đủ `20/20` LLM tắt + `8/8` câu cốt lõi Ollama thật `qwen2.5:7b` (`3/8` sinh trực tiếp qua hậu kiểm do giới hạn CPU/RAM ~35–90s/câu).
5. **TLS tên miền công khai Internet & Tự xóa dữ liệu (`auto-purge`):** giữ **TẮT / CHƯA TRIỂN KHAI CÔNG KHAI**.

---

## 12. Đợt cập nhật sau PR41 (PR42–PR45 · Đóng GS10, GS11, GS12 & Đo lại trải nghiệm thực tế)

Mốc gốc trước đợt này: `ee10737`. Đã tái hiện cả 3 bài lỗi độc lập GS10–GS12 trước khi sửa (`review_after_pr41.py`: **FAIL 3/4 mâu thuẫn**; `review_pr41_grader.mjs`: **FAIL 6/7**; `review_pr41_audit.mjs`: **FAIL** `clientAttempted=0 / notSent=12000 / accountingEquationCheck=false` — lưu tại [pr42/baseline_before_pr42.json](pr42/baseline_before_pr42.json)), triển khai lần lượt **PR42 → PR43 → PR44 → PR45** trên từng nhánh riêng và merge `--no-ff` vào `main` cục bộ (**chưa push**, giữ nguyên toàn bộ báo cáo cũ, dữ liệu hiện có và các file đang chỉnh của người dùng).

### 12.1 Tổng hợp kết quả PR42–PR45

| PR | Mức | Kết quả đã xác minh thực tế | Commit & Bằng chứng |
| --- | --- | --- | --- |
| **PR42 (GS10)** | P0 | Ràng buộc từng nhận định với đúng một mẫu trong `rag_v2.py` (`farm_id`, `timezone`, `stage`, `profile_version`, `freshness_status`, `measurements` tính kết luận bằng mã). Hậu kiểm chạy **trước** `_ensure_visible_device_names` để tiêu đề nguồn không che câu sai bên dưới; hỗ trợ giờ `UTC ↔ UTC+7` tương đương kể cả đổi ngày qua nửa đêm, chặn giờ sai (`19:42 UTC`), hai giờ mâu thuẫn, nhầm loại độ ẩm (`độ ẩm đất` ≠ `độ ẩm không khí`), dấu âm (`-30%`), đảo ngưỡng (`40–20%`), phủ định (`không nằm trong khoảng`, `thấp hơn khoảng`). Tách `response_category` (`LLM_DIRECT`, `DETERMINISTIC_FALLBACK`, `DETERMINISTIC_LLM_OFF`, `CLARIFICATION_REQUIRED`), bổ sung `f.timezone` vào `/api/v2/latest` và hiển thị rõ mốc giờ của lời giải thích (`ai-explanation-sample-time`) cùng trạng thái mẫu 1 Hz mới nhất trên Dashboard; kiểm chứng Chrome thật khi 1 Hz chạy (`seq 5 → 8`) và đổi khu giữa chừng hủy phản hồi cũ sạch bí mật. `review_after_pr37.py` **5/5 OK**, `review_after_pr41.py` **ALL OK** (4/4 mâu thuẫn bị chặn, câu đúng dùng được LLM), `test_rag_v2_isolation.py` **9/9 PASS** | `f96125e`, [pr42/README.md](pr42/README.md), [pr42/baseline_before_pr42.json](pr42/baseline_before_pr42.json), [pr42/pr42_zone_switch_mid_wait_redacted.png](pr42/pr42_zone_switch_mid_wait_redacted.png) |
| **PR43 (GS11)** | P1 | Nâng cấp `ai_eval_grader.mjs`: ưu tiên `expectedDevices` độc lập từ dữ liệu đo của harness; dùng ranh giới từ Unicode khắc phục lỗi `"khô"` khớp nhầm bên trong `"không"`; phân biệt dấu âm đơn nguyên `-30%` với dấu nối khoảng `20-30%`; kiểm tra thứ tự ngưỡng `min ≤ max`, ràng buộc loại đại lượng và giờ đo gắn mẫu (hỗ trợ `UTC+7` & đổi ngày, chặn hai giờ mâu thuẫn); loại tên khu, tiêu đề Markdown, blockquote, ngoặc kép và khối `[SRC-*]` khi chấm cực tính kết luận; tách riêng `llmAttemptedCount`, `llmDirectSuccessCount`, `llmDirectRateOfAttemptedPct`, `fallbackCount`, `clarificationCount`, `failedCount`, `finalPassRatePct`. Đạt **5/5** `review_pr37_grader.mjs`, **7/7** `review_pr41_grader.mjs` (6 câu sai trượt, câu đúng đạt), PASS `test_pr40_grader_unit.mjs`, **2/2 kiểm thử âm** thoát `exit=1`, **20/20** tắt LLM (ghi rõ không phải bằng chứng LLM chạy), và **8 câu Ollama thật `qwen2.5:7b`**: `1` hỏi lại (`Q01`), `7` lần thực gọi LLM, **`2/7` (28.6%)** trả lời trực tiếp đạt (`Q02`, `Q05`), `5` dự phòng, `7/8` (87.5%) câu cuối đúng — bộ chấm PR43 bắt được lỗi thực trên `Q17` (chân câu dự phòng chép nguyên văn ngoặc `[` từ `cited_sources` lỗi) và đã vá sạch ở `rag_v2.py` (chỉ in mã lỗi ngắn) kèm unit test; khôi phục `LLM_PROFILE=disabled` **đạt** | `840e1a1`, [pr43/README.md](pr43/README.md), [pr43/run_20q_llm_off/ai_eval_report.json](pr43/run_20q_llm_off/ai_eval_report.json), [pr43/run_full_20q_ollama8/ai_eval_report.json](pr43/run_full_20q_ollama8/ai_eval_report.json) |
| **PR44 (GS12)** | P1 | (1) Sửa `outbox-relay.service.ts` dùng `Date.getTime()` giữ đủ mili giây (`.000/.001/.925/.999`), chỉ parse chuỗi có múi giờ, trả `null` khi thiếu, và trả song song `dbMarkLagMs` (`published_at - created_at`) với `processAckLagMs` (`ackAtMs - created_at.getTime()`) trên **cùng tập ID hàng và cùng cửa sổ** (`155.08 ms` vs `158 ms`, xóa sai số giả ~925 ms). (2) Nâng cấp `audit_boot_reconciliation.mjs` nhận diện cả schema PR36 và PR41, từ chối báo cáo lạ hoặc sai/thiếu `bootId`, trả `null` (`NOT_MEASURED`) cho số liệu thiếu, kiểm tra 4-tuple `(tenant_id, device_id, seq, event_id)` bắt hoán đổi `event_id` cùng tổng, ghi `UNDETERMINED_NO_SERVER_INGRESS_LOG` khi thiếu log đầu vào máy chủ, và lưu JSON trước khi thoát `exit=1`. (3) Sửa `run_pr41_load_profiler.mjs` lưu JSON trước khi thoát `exit=1` khi trượt ngưỡng ở chế độ nghiệm thu. `review_pr41_audit.mjs` **PASS 12.000/12.000**, đối soát lại PR36 ghi đúng `618` xác nhận / `1.524` đã lưu / `10.476` `UNDETERMINED_NO_SERVER_INGRESS_LOG` (`exit=1`), `test_pr44_outbox_date_unit.mjs` **PASS**, `test_pr44_audit_fixtures.mjs` **14/14 PASS** (độc lập DB lịch sử) | `ead04c4`, [pr44/README.md](pr44/README.md), [pr44/audit_pr41_step08.json](pr44/audit_pr41_step08.json), [pr44/audit_pr36_soak.json](pr44/audit_pr36_soak.json), [pr44/neg_profiler_fail.json](pr44/neg_profiler_fail.json) |
| **PR45** | P1 | Đo lại tải thực tế trên 1 laptop dùng chung (`15.71 GiB` RAM, `C:` trống `10.68–11.55 GB`) giữ nguyên ma trận gốc, mỗi lượt đổi 1 yếu tố: **Run 01** (`100 dev × 120s × 0 Chrome · burst`): **ĐẠT** `12.000/12.000`, `srvPersist 115/125 ms`, `outbox DB/Proc 112.91/135 ms` (2.000 hàng), `ws 140/125 ms`; **Run 02** (`100 dev × 120s × 0 Chrome · staggered`): **ĐẠT** `12.000/12.000`, `srvPersist 22/18 ms`, `outbox DB/Proc 172.09/186 ms`, `ws 175/175 ms`; **Run 03** (`100 dev × 120s × 4 Chrome thật · staggered`, 2 phiên ngắt mạng 6s): **ĐẠT TOÀN BỘ MA TRẬN** (`exit=0`, `12.000/12.000`, DOM worst `p95=1.146 ms / p99=1.525 ms`, `0` mất DOM, phục hồi `503–1.004 ms`); **Run 04** (`100 dev × 120s × 10 Chrome thật · staggered`): **TRƯỢT CỔNG UI (`exit=1`)** dù backend/PG/WS vẫn đạt 100% (`12.000/12.000`, `srvPersist 16/17 ms`, `ws 200/215 ms`, audit `exit=0`), 10 Chrome chiếm `2.576 MB` làm DOM p99 chạm `5.129 ms` (> 5.000 ms) và 4–5 mẫu DOM thiếu/phiên; **Run 05A & 05B** (`10 dev 1 Hz × 2 Chrome × 2 tài khoản cùng tên Khu A` + hỏi AI đồng thời): **ĐẠT (`exit=0`)** ở cả tắt LLM (`260/260`, DOM p95 `625/1.050 ms`, `4/4` AI) và Ollama thật `qwen2.5:7b` (`2.100/2.100`, `0` lần gọi LLM từ dữ liệu 1 Hz, Dashboard cập nhật liên tục `201/199` tick với DOM p95 `990/650 ms` khi chờ LLM `62–91s`, `4/4` câu cuối đúng với `1/4 = 25%` LLM trực tiếp & `3/4` fallback, `0` rò chéo, khôi phục tắt LLM sạch) | `d7098dc`, [pr45/README.md](pr45/README.md), [pr45/run_03_100dev_120s_4b_staggered.json](pr45/run_03_100dev_120s_4b_staggered.json), [pr45/run_04_100dev_120s_10b_staggered.json](pr45/run_04_100dev_120s_10b_staggered.json), [pr45/run_05a_concurrent_iot_2b_ai_llm_off.json](pr45/run_05a_concurrent_iot_2b_ai_llm_off.json), [pr45/run_05b_concurrent_iot_2b_ai_ollama.json](pr45/run_05b_concurrent_iot_2b_ai_ollama.json) |

### 12.2 Kết quả hồi quy toàn hệ thống sau PR45 (`HEAD = d7098dc`)

- **26/26 bộ kiểm thử tự động ĐẠT (`exit=0`)**:
  - `review_after_pr32.py` (3/3), `review_pr31_gate.mjs` (7/7), `review_after_pr37.py` (5/5), `review_pr37_grader.mjs` (5/5), `review_after_pr41.py` (ALL OK), `review_pr41_grader.mjs` (7/7), `review_pr41_audit.mjs` (PASS 12.000/12.000)
  - `test_pr40_grader_unit.mjs` (PR40+PR43), `test_pr44_outbox_date_unit.mjs`, `test_pr44_audit_fixtures.mjs` (14/14), `test_pr35_soak_gate.mjs` (18/18), `review_gs02_dom.mjs` (4/4), `test_pr13_retry.py` (7/7), `test_pr33_https_timing.py` (9/9), `review_mqtt_ack.py`, `run_t00.mjs` (12/12)
  - Bộ 5 unittest stream/recovery độc lập (`review_stream_cases.py` 5/5, `review_pr18_recovery.py` 3/3, `review_pr23_stream.py` 4/4, `review_after_pr27.py` 2/2, `review_gs01_migration.py` 1/1)
  - `review_pr23_alert_pg.ps1` & `review_late_pg.ps1`
  - Agent Core `pytest` (toàn bộ thư mục `Smurf/services/agent-core/tests/`), `npx tsc --noEmit --incremental false` cho cả `web-backend` & `web-frontend` (`0` lỗi)
- Demo cũ (`Smurf/services/database-saver/data/smurf_database.sqlite`, `87.932.928` bytes) còn nguyên vẹn; stack `agrimind_v2_test` khỏe (`status=OK`, `postgres=READY`, `kafka.consumer=true`, `LLM_PROFILE=disabled`, `OLLAMA_PROCS=0`).

### 12.3 Hạng mục chưa chạy / chưa kiểm chứng sau PR45 (giữ trạng thái mở trung thực)

1. **100 thiết bị × 10 Chrome trên máy tách biệt / 50 Chrome × 30 phút / 8 giờ:** **CHƯA ĐẠT / CHƯA CHẠY** — trên laptop đơn dùng chung, mốc đã kiểm chứng đạt trọn ma trận gốc là **100 thiết bị × 120s × 4 Chrome thật**; ở **10 Chrome**, phía máy chủ/PG/WS vẫn đạt 100% (`12.000/12.000`, `ws p95 200/215 ms`) nhưng DOM p99 phía 10 Chrome chạm `5.129 ms` (> `5.000 ms`) khi Chrome dùng `2.576 MB` RAM; mốc 8 giờ cần dự phóng `61.09 GB` trong khi ổ `C:` chỉ còn `10.68–11.01 GB` nên đã dừng đúng quy tắc tài nguyên.
2. **T16 — Bo mạch ESP32 phần cứng vật lý thật:** **CHƯA KIỂM CHỨNG** (thiếu phần cứng vật lý).
3. **TLS tên miền công khai Internet (CA thật) & Tự xóa dữ liệu (`auto-purge`):** **CHƯA TRIỂN KHAI CÔNG KHAI / GIỮ TẮT**.
4. **Tỷ lệ trả lời trực tiếp của Ollama `qwen2.5:7b` trên CPU laptop:** mới đạt `2/7` (28.6%) ở bộ 8 câu PR43 và `1/4` (25.0%) khi hỏi song song cùng tải 1 Hz ở PR45 do giới hạn CPU/RAM (`62–91s`/câu); các câu còn lại được hậu kiểm chặn an toàn và chuyển về câu trả lời xác thực từ cảm biến (`0` rò chéo tenant).

---

## 13. Đợt cập nhật sau PR45 (PR46–PR49 · Đóng GS13, GS14 & Truy nguyên GS15)

Mốc gốc trước đợt này: `d913ab0`. Đã tái hiện hai bài đối chứng GS13 trước khi sửa (`review_after_pr45.py`: **FAIL 3/4** đảo thiết bị / sai chiều kết luận / đảo giờ; `review_pr45_grader.mjs`: **FAIL 3/4** — lưu tại [pr46/baseline_before_pr46.json](pr46/baseline_before_pr46.json)), triển khai lần lượt **PR46 → PR47 → PR48 → PR49** trên từng nhánh tính năng riêng và gộp `--no-ff` vào nhánh `main` cục bộ (**chưa push**, giữ nguyên toàn bộ báo cáo cũ `pr28..pr45`, dữ liệu người dùng, ngưỡng nghiệm thu gốc và các tệp đang sửa của người dùng).

### 13.1 Tổng hợp kết quả PR46–PR49

| PR | Mức | Kết quả đã xác minh thực tế | Commit & Bằng chứng |
| --- | --- | --- | --- |
| **PR46 (GS13 API & UI)** | P0 | Trong `rag_v2.py`, tạo danh sách nhận định theo từng đầu dò (`zone_id`, `device_id`, `event_id`, `display_label`, `event_time`, đại lượng, đơn vị, kết luận tính bằng mã từ hồ sơ cây), tự động phân biệt hai thiết bị trùng tên (`(cảm biến #1)` cùng khu hoặc `(Khu · Nông trại)` khác nông trại) mà không lộ UUID nội bộ. Dựng bảng số liệu xác thực bằng mã (`ai-verified-evidence-table` trong `MultiTenantDashboard.tsx` + đồng bộ `buildLocalGroundedAnswer` ở `v2.controller.ts` với `lt.event_id`). Bổ sung hậu kiểm nguyên tử từng hàng (`_split_atomic_probe_segments`, `_validate_probe_row_binding`) chặn đảo hai thiết bị, đảo hai giờ đo, ngược chiều kết luận một hàng, ghép tên câu 1 với số liệu câu 2, thiếu hàng, hai mâu thuẫn, trùng tên không phân biệt, đảo mẫu cũ/mới và khu không có hồ sơ. Đạt **4/4 OK** `review_after_pr45.py`, **ALL OK** `review_after_pr41.py`, **5/5 OK** `review_after_pr37.py`, **10/10 PASS** `test_rag_v2_isolation.py`, Chrome E2E `test_pr46_two_probes_ui.mjs` (`zeroRawUuidsVisible=true`, `zeroInternalTenantIdVisible=true`) và đổi khu giữa chừng `test_pr42_live_drift_and_zone_switch.mjs` | `a488d98`, [pr46/README.md](pr46/README.md), [pr46/baseline_before_pr46.json](pr46/baseline_before_pr46.json), [pr46/pr46_two_probes_table_redacted.png](pr46/pr46_two_probes_table_redacted.png) |
| **PR47 (GS13 Grader & Ollama 8Q)** | P1 | Nâng cấp `ai_eval_grader.mjs` với bộ kiểm chứng hàng đầu dò độc lập bằng JS (`computeIndependentExpectedVerdict`, `splitAtomicVisibleRows`, `verifyPerProbeRowBindings`) đọc cả bảng Markdown lẫn câu rời, trả mã lỗi chi tiết theo từng hàng (`ROW_VALUE_MISMATCH[...]`, `ROW_TIME_MISMATCH[...]`, `ROW_VERDICT_MISMATCH[...]`, `ROW_MISSING[...]`), thống kê `sameTenantDeviceBindingErrors` **tách riêng** khỏi `crossTenantLeaks`, và bỏ dung sai `±1 phút` trên giờ ISO ở cả `ai_eval_grader.mjs` lẫn `rag_v2.py`. Đạt **4/4 PASS** `review_pr45_grader.mjs`, **7/7** `review_pr41_grader.mjs`, **5/5** `review_pr37_grader.mjs`, `test_pr40_grader_unit.mjs` **PASS**, **20/20** tắt LLM, và chạy lại **8 câu Ollama thật `qwen2.5:7b` (`run_my2wf3fp`)**: **PASS (`exit=0`)**, **8/8 (100%)** câu cuối đúng, **5/7 (71,4%)** LLM trả lời trực tiếp đạt (`Q02`, `Q03`, `Q11`, **`Q17` ĐẠT TRỰC TIẾP**, `Q18`), `2` dự phòng an toàn (`Q05`, `Q13`), `1` hỏi lại (`Q01`), `0` rò chéo, `0` lỗi gán nhầm thiết bị cùng chủ, `timeToSnapshot p95 = 219 ms`, `timeToExplain p95 = 41.598 ms`, khôi phục `LLM_PROFILE=disabled` **xác minh đạt** | `5520579`, [pr47/README.md](pr47/README.md), [pr47/run_20q_llm_off/ai_eval_report.json](pr47/run_20q_llm_off/ai_eval_report.json), [pr47/run_full_20q_ollama8/ai_eval_report.json](pr47/run_full_20q_ollama8/ai_eval_report.json) |
| **PR48 (GS14 Concurrent AI + DOM)** | P1 | Nâng cấp `test_pr45_concurrent_iot_browser_ai.mjs` lưu sổ phát từng mẫu (`tenant`, `deviceId`, `bootId`, `seq`, `eventId`, `measuredAt`) và đối chiếu giờ từ sổ phát độc lập (không lấy từ API trả về). Áp dụng cửa sổ chờ chặt `[windowStartMs, windowEndMs]` riêng từng câu/tài khoản (bỏ đệm sau phản hồi; phản hồi nhanh `< 5.000 ms` ghi `INSUFFICIENT_OBSERVATION_WINDOW`), đo `maxInterTickGapMs` / `direct` / `coalesced` / `timedOut` / `missing`, phân biệt `single_process_2_contexts` (1 PID Chrome) với `two_independent_processes` (2 PID Chrome), đo riêng `webUiAnswerVisibleMs` và `nodeApiExplainMs`. Bổ sung bộ đếm lớp gọi LLM thật (`chat_invocations_total` trong `openai_compat.py` → `/api/v2/rag/metrics` → `/api/v2/metrics` `aiRagMetrics`, trượt nếu thiếu). Tách ca CLI `test_pr44_audit_fixtures.mjs` chạy **ngoại tuyến 100%** qua `--pg-audit-file`. Xác minh: **Run 01** (chờ 5,5s, 1 Chrome) **PASS** (`6/6` tick, `maxGap 1.005/1.002 ms`), **Run 02** (chờ 5,5s, 2 tiến trình Chrome) **PASS** (`6/6` tick, `maxGap 1.006/1.010 ms`), **Run 03** (tắt LLM 219 ms) ghi đúng `INSUFFICIENT_OBSERVATION_WINDOW`, **Neg 01** (đóng băng DOM rồi nhả ở giây cuối) **TRƯỢT `exit=1`** (`maxGap 4.932/5.769 ms`), **Neg 02** (tiêm giờ sai `19:42 UTC`) **TRƯỢT `exit=1`**, `test_pr48_wait_window_unit.mjs` **PASS** | `8e68d74`, [pr48/README.md](pr48/README.md), [pr48/run_01_simulated_wait_5s_single_chrome.json](pr48/run_01_simulated_wait_5s_single_chrome.json), [pr48/run_02_simulated_wait_5s_two_chrome_procs.json](pr48/run_02_simulated_wait_5s_two_chrome_procs.json), [pr48/neg_01_dom_freeze.json](pr48/neg_01_dom_freeze.json), [pr48/neg_02_wrong_time.json](pr48/neg_02_wrong_time.json) |
| **PR49 (GS15 Truy nguyên 10 phiên)** | P1 | Bổ sung ghi dấu vết 6 chặng theo từng `seq` (`emitter → DB → wsEmit → browserWsRx → reactFlush → DOM`) + `wsStats` phía máy chủ và chứng minh 3 nguyên nhân gốc bằng thực nghiệm đối chứng (`trace_01`, `diag_a`, `diag_b`): (1) **Rò rỉ chặn mạng CDP `Network.emulateNetworkConditions` trong cùng tiến trình Chrome** làm `wsEmitToBrowserWs` trên cả 8 phiên liên tục treo `4.357–5.577 ms` tại đúng giây 42–48 (tách tiến trình riêng ở `diag_b` loại bỏ 100% ảnh hưởng); (2) **Lỗi ứng dụng & trình chạy**: `MultiTenantDashboard.tsx` thiếu cạnh gộp `older->newer` khi gói đến lệch thứ tự hoặc `loadSnapshot` nhảy mẫu + cắt `.slice(-12)`, và `run_multi_browser_soak.mjs` dùng `.splice()` phá hủy bộ đệm quan sát, chưa đợi WS `SUBSCRIBED`, chặn máy phát khi gọi `setOffline`, và tiếp tục đếm tuổi mẫu trong 25 giây đối soát SQL; (3) **Trần tài nguyên 1 laptop (`15,71 GB` RAM)**: sau khi sửa, `unexplainedMissing` giảm về **`0` trên 18/18 phiên** (`run_01`, `run_01b`, `run_02`) và cả **8/8 phiên liên tục ở lượt 10 phiên đều đạt toàn bộ ngưỡng DOM** (`0` thiếu, `0` quá hạn, `p95 ≤ 1.825 ms`, `p99 ≤ 3.699 ms`), nhưng toàn lượt 10 phiên (`run_02`) **chưa đạt tổng thể** vì 10 Chrome (`3.004 MB`) đẩy VM máy chủ lên `97,9%` gây `scheduleLag 1.800 ms`, `158` lỗi socket (`11.842/12.000` mẫu khớp 3 bảng PG) và timeout CDP ở 2 phiên ngắt mạng. Thang tăng tải đồng thời IoT + 2 tiến trình Chrome + chờ AI 5,5 giây (có kiểm toán PG 3 bảng `--strict`): **10 thiết bị PASS**, **20 thiết bị PASS (`600/600`)**, **40 thiết bị PASS (`1.200/1.200`)**, **100 thiết bị FAIL (`3.800/3.800` PG PASS nhưng `waitWinA 4<5` tick trực tiếp)** | `77c63d2`, [pr49/README.md](pr49/README.md), [pr49/trace_01_repro_100dev_120s_10b.json](pr49/trace_01_repro_100dev_120s_10b.json), [pr49/run_01_100dev_120s_4b_staggered.json](pr49/run_01_100dev_120s_4b_staggered.json), [pr49/run_02_100dev_120s_10b_staggered.json](pr49/run_02_100dev_120s_10b_staggered.json), [pr49/run_04_40dev_2b_ai_simulated_wait_5s.json](pr49/run_04_40dev_2b_ai_simulated_wait_5s.json), [pr49/run_05_100dev_2b_ai_simulated_wait_5s.json](pr49/run_05_100dev_2b_ai_simulated_wait_5s.json) |

### 13.2 Kết quả hồi quy toàn hệ thống sau PR49 (`HEAD = 77c63d2`)

- **27/27 bộ kiểm thử tự động ĐẠT (`exit=0`)**:
  - Đối chứng Codex GS02–GS15: `review_after_pr32.py`, `review_pr31_gate.mjs`, `review_after_pr37.py`, `review_pr37_grader.mjs`, `review_after_pr41.py`, `review_pr41_grader.mjs`, `review_pr41_audit.mjs`, **`review_after_pr45.py` (GS13 API 4/4)**, **`review_pr45_grader.mjs` (GS13 Grader 4/4)**, `review_gs02_dom.mjs`
  - Unit & cổng kiểm thử: `test_pr40_grader_unit.mjs`, `test_pr44_outbox_date_unit.mjs`, `test_pr44_audit_fixtures.mjs` (**ngoại tuyến 100%**), `test_pr48_wait_window_unit.mjs`, `test_pr35_soak_gate.mjs`, `test_pr13_retry.py`, `test_pr33_https_timing.py`, `review_mqtt_ack.py`, `run_t00.mjs`
  - Stream/Recovery & PG: `review_stream_cases.py`, `review_pr18_recovery.py`, `review_pr23_stream.py`, `review_after_pr27.py`, `review_gs01_migration.py`, `review_pr23_alert_pg.ps1`, `review_late_pg.ps1`
  - Agent Core `pytest Smurf/services/agent-core/tests/`: **PASS (`exit=0`)**
  - `npx tsc --noEmit --incremental false` cho cả `web-backend` và `web-frontend`: **0 lỗi**
- Dữ liệu cũ (`Smurf/services/database-saver/data/smurf_database.sqlite`, `87.932.928` bytes) còn nguyên vẹn; `rag_v2.py` trong container `agrimind_v2_test-agent-core-v2-1` trùng khớp SHA-256 với mã nguồn trên máy (`RAG_HASH_MATCH=True`); `LLM_PROFILE=disabled`.

### 13.3 Hạng mục còn mở / CHƯA ĐẠT / CHƯA KIỂM CHỨNG sau PR49

1. **100 thiết bị × 10 phiên Chrome × 120 giây trên 1 máy laptop đơn:** **CHƯA ĐẠT TỔNG THỂ** (`run_02`: 8/8 phiên liên tục đã đạt DOM với `0` thiếu / `0` quá hạn / `p95 ≤ 1.825 ms` / `p99 ≤ 3.699 ms`, nhưng VM máy chạm `97,9%` gây nghẽn máy phát cục bộ); cần máy thứ hai tách Chrome và bộ tạo tải để nghiệm thu mốc 10–50 phiên.
2. **100 thiết bị đồng thời 2 Chrome + chờ AI 5,5 giây (`run_05`):** **CHƯA ĐẠT** `waitWinA` (`4 < 5` tick trực tiếp do burst 100 thiết bị đồng loạt trên 1 máy, dù PG 3 bảng khớp `3.800/3.800` và `0` mẫu thiếu). Cấu hình demo đồng thời đã kiểm chứng **ĐẠT lặp lại** là **`10–40 thiết bị × 1 Hz` + `2` tiến trình Chrome độc lập + `LLM_PROFILE=disabled`**.
3. **20–100 thiết bị đồng thời cùng Ollama `qwen2.5:7b` cục bộ:** **CHƯA CHẠY** do trần bộ nhớ/đĩa an toàn trên laptop hiện tại (`VM trống 3,96 GB`, ổ `C:` `6,46 GB`).
4. **Mốc 50 phiên Chrome, chạy dài 30 phút / 8 giờ, thiết bị vật lý ESP32 (T16), HTTPS/WSS TLS công khai và `auto-purge`:** giữ nguyên trạng thái **CHƯA KIỂM CHỨNG / CHƯA BẬT**.



