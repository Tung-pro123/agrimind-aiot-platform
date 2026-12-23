# 3 · Danh sách việc cho Gemini

[Quay về kế hoạch](README.md) · [Ca kiểm thử](04-nghiem-thu.md)

Phạm vi đánh giá tại `990bd78`. Đường dẫn rút gọn trong bảng tính từ `Smurf/services/`, trừ nơi ghi rõ. **Đã có** chỉ xác nhận thành phần tồn tại. **Cần đổi** là chênh lệch giữa hành vi quan sát được và mục tiêu mới. **Cần kiểm chứng** là việc chưa đủ bằng chứng để kết luận. Các yêu cầu cách ly phải kiểm thử ở môi trường thử riêng trước khi bật với người dùng.

## Danh mục hiện trạng và rủi ro cần xử lý

| ID | Hiện trạng và nơi bắt đầu | Đầu việc còn thiếu | PR |
| --- | --- | --- | --- |
| D01 | Đã có `web-backend/src/session.ts` với người dùng và vai trò | Mô hình không gian riêng, quyền tài nguyên và phiên bản quyền, vòng đời đăng xuất và thu hồi | 01, 02 |
| D02 | `web-backend/src/modules/iot/iot.service.ts` có owner, zone, ánh xạ, cấp khóa và giới hạn HTTP 120 gói/phút theo bộ nhớ tiến trình | Đưa quan hệ sở hữu vào mọi đường xử lý, ID bất biến, quota dùng chung, kiểm tra vòng đời thiết bị và khóa | 01–03, 06 |
| D03 | `web-frontend/src/app/settings/page.tsx` có tạo, đổi khóa, gửi thử, nhật ký. `lib/iotSnippets.ts` có ví dụ ESP32 đợi 10 giây | Trình hướng dẫn, kiểm tra cấu hình trước khi cấp, xác minh 1 Hz và phần cứng thật | 04, 06 |
| D04 | `Smurf/simulator/main.py` mặc định 2 giây. `web-frontend/src/app/api/simulation/route.ts` điều khiển mô phỏng | Không gian thử riêng, nhịp cấu hình được, phân tách phiên mô phỏng từng chủ, tránh ảnh hưởng người khác | 00, 04, 06 |
| D05 | `ingestion-stream-engine/src/mqtt_bridge.py` chuyển MQTT đến topic gốc. HTTP chuẩn hóa riêng tại NestJS | Hợp nhất kiểm tra, xác nhận ứng dụng, môi trường thật có cấp quyền thiết bị và kết nối mã hóa | 03, 06 |
| D06 | HTTP có nhánh cập nhật live khi Kafka chưa nhận. Nhật ký tiếp nhận hiện giới hạn 200 hàng | Biên nhận bền vững, outbox, retry có giới hạn, trạng thái hiển thị đúng và khả năng đối soát | 03 |
| D07 | `database-saver/db.py` có lưu SQLite và offset, `main.py` xử lý nhiều loại kết quả | Migration PostgreSQL, khóa duy nhất theo sự kiện, phân quyền theo hàng, lưu cảnh báo và kiểm thử phục hồi | 01, 03, 05, 07 |
| D08 | `web-backend/src/modules/kafka/kafka.service.ts` giữ dữ liệu gần nhất và phát sự kiện. `websocket/events.gateway.ts` quản lý phiên và vai trò | Định tuyến theo chủ, nguồn, khu, thiết bị và người nhận, đồng bộ sau reconnect, kiểm chứng nhiều gateway | 02, 05, 09 |
| D09 | `web-frontend/src/app/hooks/useTelemetry.ts` đọc cả WebSocket và REST, gồm truy vấn 5 giây | Mốc đồng bộ, cập nhật theo lô, ngắt tải định kỳ thừa, xóa dữ liệu cũ khi chuyển tài khoản | 05 |
| D10 | `windowing.py` trong stream engine tạo một bản ghi trượt toàn trại. `watermark.py` dùng một mốc, `aggregators.py` gom trường số | Tách theo khu, nguồn, thiết bị, loại chỉ số và hồ sơ. Kiểm thử dữ liệu đến muộn, mất đoạn, khởi động lại | 07 |
| D11 | `signals.py` xét mã mô phỏng và thiết bị mẫu. `web-backend/src/crops.ts`, `web-frontend/src/app/lib/crops.ts` và bộ tổng hợp dùng hồ sơ khu A hoặc ID mẫu | Quy tắc theo khả năng đo, hồ sơ phiên bản hóa, ngưỡng và nhịp từng loại, khử trùng cảnh báo | 07 |
| D12 | `agent-core/agent_core/devices.py`, `state/store.py`, `tools/agronomy.py` có danh mục thiết bị và trạng thái nghiệp vụ | Tra cứu cảm biến theo khu và khả năng đo, cách ly hội thoại, bộ nhớ, tài liệu, cache và kết quả công cụ | 08 |
| D13 | `ai-agent/main.py` nhận dữ liệu tổng hợp. `fuzzy-agent/src/services/message_broker.py`, Agent Core và NestJS có các nhánh riêng | Lập bảng nguồn và đích thực tế, một chủ thể phụ trách mỗi đầu ra, ngăn phát trùng và loại bỏ nhánh chưa nối khỏi giao diện thật | 00, 08 |
| D14 | Có module kế hoạch, nhiệm vụ, yêu cầu, diễn đàn, RAG, phiên và nhật ký tác tử | Cần kiểm chứng quyền cho cả đọc, ghi, đếm, cập nhật, xuất, thông báo và liên kết đính kèm. Tắt tính năng chưa sẵn sàng ở bản nhiều người | 00, 02, 08 |
| D15 | `Smurf/docker-compose.yml` và `docs/engineering/compose.local.yaml` phục vụ triển khai cục bộ | Cấu hình thật riêng, điểm nhận thiết bị, chứng chỉ, mạng nội bộ, quản lý khóa, nhật ký đã lọc, sao lưu và diễn tập chuyển đổi | 06, 09, 10 |
| D16 | Đợt rà trước có 3/4 bài stream đạt với hồ sơ hiện hành, 4/4 khi tách cấu hình hồ sơ. Hai package web có lệnh build | Cô lập fixture, bổ sung lệnh test tự động, báo cáo theo commit, CI và thử tải có thể lặp lại | 00, 09 |
| D17 | Chưa có số đo đầu cuối cho mục tiêu mới | Đo riêng đường nhận, lưu, web, cảnh báo, AI, giới hạn theo chủ và chi phí lưu giữ. Không công bố công suất khi chưa đo | 09, 10 |

## Trình tự thực hiện

**P0** chặn mở dữ liệu thật khi chưa đạt cách ly hoặc độ tin cậy. **P1** hoàn thiện khả năng sản phẩm và phát hành. **P2** chỉ mở rộng sau khi đo. Luồng HTTPS đầu tiên cần PR00 → 01 → 02 → 03 → 04 → 05. PR06, 07 và 08 lần lượt bổ sung MQTT, xử lý và AI. PR09 và PR10 kiểm chứng toàn hệ thống. Giữ thay đổi phía sau cờ tính năng cho tới khi qua điều kiện tương ứng.

### PR00 · P0 · Cố định mốc và tạo bộ kiểm thử

- [x] Ghi commit (`990bd78`), giữ nguyên dữ liệu demo cũ. Tạo Compose thử độc lập (`docs/engineering/compose.v2-test.yaml`) bằng project, volume, topic v2, PostgreSQL 16, Mosquitto TLS, khóa và cổng riêng (`13000/18000/18100/15432/18883/19092`).
- [x] Tạo manifest đầy đủ tại `docs/engineering/iot-da-nguoi-dung/manifest-quyen.md`; mặc định đóng các endpoint v1 chưa cách ly (`410 Gone`) khi `MULTI_TENANT_MODE=true`.
- [x] Tách đủ 3 ca kiểm thử (không hồ sơ, hồ sơ trước mẫu, hồ sơ mới hơn mẫu) trong `test_telemetry.py` và bổ sung fixture chung `Smurf/contracts/` cho cả TS/Node và Python.
- [x] Tạo lệnh test tự động (`run_t00.mjs`, `test_contract_v2.py`, `generator.mjs`, `run_browser_t13.mjs`). Đã xác minh **G0 (T00)** chạy lặp 2 lần đạt 100%.

### PR01 · P0 · Nền dữ liệu và chủ sở hữu

- [x] Tạo migration có phiên bản (`Smurf/db/migrations/001_roles_and_schema.sql`, `002_rls_policies.sql`) trên PostgreSQL 16 với `tenant_id NOT NULL`, khóa ngoại ghép và chính sách RLS (`ENABLE/FORCE ROW LEVEL SECURITY`) cho `agrimind_app` (`NOBYPASSRLS`).
- [x] Tạo `PgService` (`withTenant` dùng `SET LOCAL app.tenant_id` + `RESET`, tách `agrimind_app` và `agrimind_worker`) và `TenantRepository`.
- [x] Hỗ trợ trại, khu, thiết bị UUID bất biến (cho phép trùng `display_code` `"Độ ẩm 01"` giữa các chủ), hồ sơ cây phiên bản hóa và lịch sử `device_bindings` không chồng lấn. Đã nghiệm thu **T01, T02, T14 phần dữ liệu** (`run_pr01_rls.mjs`).

### PR02 · P0 · Quyền web và API

- [x] Tập trung hóa kiểm tra phiên, nguồn truy cập và phạm vi `tenantContext` trong `web-backend/src/main.ts` và `session.ts` (`tenantId`, `permVersion`, fail-closed khi PG lỗi).
- [x] Triển khai `/api/v2/*` (`farms`, `zones`, `crop-cycles`, `iot/devices`, `telemetry`, `alerts`, `plans`, `tasks`, `ai`, `rag`, `privacy/export`) và đóng các route v1 chưa cách ly (`410 Gone`), chặn `ADMIN`/`EXPERT` khỏi dữ liệu nông trại riêng (`403`).
- [x] Bảo vệ cookie phiên `HttpOnly`, kiểm tra `Origin`, gắn `Cache-Control: no-store`, tách dữ liệu riêng khỏi diễn đàn công cộng.
- [x] Đã nghiệm thu **T01–T03 và T13** (`run_acceptance_e2e.mjs`, `run_browser_t13.mjs`).

### PR03 · P0 · Đường nhận HTTPS bền vững

- [x] Xây bộ kiểm tra schema v2 chung, ánh xạ theo thiết bị, kiểm tra đơn vị/phạm vi kỹ thuật/đồng hồ lệch quá 5 phút, cấp khóa SHA-256 và token-bucket quota theo thiết bị + tenant (`IngestV2Service`).
- [x] Giao dịch PostgreSQL nguyên tử ghi `ingest_receipts`, `telemetry_raw`, `latest_telemetry` (chỉ cập nhật khi mới hơn) và `outbox` (`202` mới / `200` lặp / `409` xung đột / `429` / `503`); tách worker `OutboxRelayService` có retry backoff.
- [x] Khởi tạo topic v2 (`telemetry.raw.v2`, `telemetry.windows.v2`, `alerts.v2`, `ai.results.v2`) và nâng cấp `database-saver/saver_v2.py` chỉ ghi dẫn xuất kèm `consumer_offsets`. Đã nghiệm thu **T04, T06, T08** (và một phần **T09**).

### PR04 · P1 · Hướng dẫn và dữ liệu thử

- [x] Triển khai đủ 9 bước kết nối tại `MultiTenantOnboardingHub.tsx` (kích hoạt trên `/settings` khi `multiTenantMode=true`), kèm cảnh báo “Chỉ dùng được trên máy chạy AgriMind” khi endpoint là localhost.
- [x] Bổ sung mẫu 1 Hz dùng đồng hồ đơn điệu cho ESP32 C++, Python HTTPS, MQTT TLS và cURL (`iotSnippets.ts`, không nhúng bí mật trong mã); tách riêng `POST /preview` (không lưu) và `POST /test` (`source=test`, không làm thiết bị thật trực tuyến).
- [x] Đã nghiệm thu **T04, T07**; lưu ý `T16` mới diễn tập phần mềm, chưa kiểm chứng trên phần cứng vật lý thật.

### PR05 · P0 · Hiển thị đúng người và phục hồi kết nối

- [x] Nâng cấp `kafka.service.ts` và `events.gateway.ts` sang định tuyến nghiêm ngặt theo `tenant_id` (`emitToTenant`), kiểm tra lại phiên & `permVersion`, ngắt ngay khi thu hồi (`disconnectTenant` mã `1008`) và giới hạn bộ đệm cho trình duyệt chậm (`RESYNC_REQUIRED`).
- [x] Áp dụng cho live telemetry, trạng thái thiết bị, cảnh báo, cập nhật hồ sơ cây và tác vụ v2; chặn mọi sự kiện riêng thiếu `tenant_id`.
- [x] Nâng cấp `AuthProvider.tsx` (`sessionKey` theo `user.id + tenantId + sessionEpoch` xóa sạch state khi đổi tài khoản), `useWebSocket.ts` (đăng ký scope + xử lý `ACCESS_REVOKED`) và `MultiTenantDashboard.tsx` (gom cập nhật 1 lần/giây). Đã nghiệm thu **G1** (`T01–T04`, `T07`, `T08`, `T10`, `T13`). **Chưa chạy:** `T15` với 2 bản sao gateway.

### PR06 · P0 trước khi bật MQTT · Thiết bị thật

- [x] Cấu hình Mosquitto TLS 8883 (`docs/engineering/mosquitto-v2/mosquitto.conf`, script sinh chứng chỉ thử cục bộ ngoài Git `generate-test-certs.ps1`), cấp tài khoản & ACL theo topic từng thiết bị (`MqttAclService`) kèm cơ chế reload live khi tạo/xoay/thu hồi khóa.
- [x] Triển khai `mqtt_bridge_v2.py` chuyển mẫu từ topic đã qua ACL sang `/api/v2/internal/mqtt-ingest` (xác thực `X-Internal-Service-Token`) và chỉ gửi ACK ứng dụng trên `agrimind/v2/devices/{uuid}/ack` sau khi PostgreSQL xác nhận. Đã nghiệm thu **G2 phần mềm** (`T04–T08`).
- [ ] Kiểm chứng thực tế trên phần cứng ESP32 vật lý và cấu hình TLS/domain triển khai thật (**T16 / G5 — chưa chạy**).

### PR07 · P0 · Tín hiệu, cửa sổ và hồ sơ cây

- [x] Triển khai `ingestion-stream-engine/src/v2_engine.py`: watermark riêng từng luồng, quy tắc nhanh theo khả năng đo (`STORM`/`RAIN`/`DRY_SOIL`/`WET_SOIL`/`AIR_TEMP`/`PUMP_FAULT`, xác nhận 3 mẫu, khử trùng lặp, tự đóng khi hồi phục, không phụ thuộc `WEATHER_01` hay `simulation_id`), cửa sổ 1m/10m/1h tách nghiêm ngặt theo `(tenant, source, farm, zone, device, profile_ver)`.
- [x] Sử dụng hồ sơ cây theo khu và phiên bản từ PostgreSQL, phân biệt hoàn toàn `soil_temperature_c` với `air_temperature_c`.
- [x] Lưu cảnh báo mở/đóng kèm bằng chứng vào PostgreSQL qua `saver_v2.py`. Đã nghiệm thu **T06, T11, T12** và **T14 cốt lõi** (`test_v2_engine.py` + `run_acceptance_e2e.mjs`).
- [x] *(Bổ sung tại PR11, PR12, PR14)*: Đã đóng R01/R02/R04/R05/R06 và bổ sung checkpoint PostgreSQL `stream_checkpoints` kèm commit thủ công (`enable_auto_commit=False`) và `OrderedDedupSet` cho **T09** (`test_t09_recovery.py`, `review_stream_cases.py` 5/5, `review_late_pg.ps1` đạt).

### PR08 · P0 trước khi bật AI · Dự báo, Fuzzy, tác tử và RAG

- [x] Tách đường RAG & AI v2 (`/api/v2/ai/ask`, `/api/v2/rag/documents` ↔ `agent-core/api/rag_v2.py`), thêm cột `owner_tenant_id` và lọc quyền **trước** FTS5 & TF-IDF trong `RagStore` & `HybridRetriever`.
- [x] Gắn snapshot cảm biến trực tiếp lấy qua PostgreSQL RLS theo từng tenant, kiểm tra lại `permVersion` trước khi trả kết quả, loại bỏ giả định thiết bị cố định `SOIL_01` và chạy ổn định khi `LLM_PROFILE=disabled`. Đã nghiệm thu **G3** (`T11`, `T12`, `T17`).
- [x] *(Bổ sung tại PR16)*: Nối đường gọi `llm_client` trong `rag_v2.py`, phân tách rõ `grounded_deterministic_llm_off` vs `llm_generated_grounded` vs `llm_fallback_deterministic`, thêm giới hạn tốc độ/song song theo từng tenant và kiểm thử mock LLM/timeout/thu hồi quyền giữa chừng (`test_rag_v2_isolation.py` 5/5 đạt). Đã lập bảng đầu vào/đầu ra Fuzzy & PyTorch tại `manifest-quyen.md` và giữ hai nhánh cũ ở trạng thái tắt trong `compose.v2-test.yaml`. *(Chưa kiểm chứng với server LLM sống Ollama/Gemini.)*

### PR09 · P1 · Khả năng vận hành và mở rộng

- [x] Bổ sung endpoint giám sát `GET /api/v2/metrics` (số nhận, trùng, xung đột, từ chối, rate-limit, p50/p95/p99 ingest, độ sâu và tuổi outbox, số socket WS).
- [x] *(Nâng cấp tại PR17)*: Đã chạy đo tải ngắn **1 Hz** đối soát chặt 4 tập ID (`nominal`, `accepted`, `persistedInPg`, `wsDeliveredUnique`) cho 10 thiết bị (150/150 = 100%, p95 A=46 ms / B=79 ms) và **100 thiết bị** (1.500/1.500 = 100%, 80/20 noisy neighbor, 0 rò rỉ, 0 mất ID; lưu ý Tenant B ingest p95 = 589 ms > 500 ms trên 1 máy Docker Windows) kèm đo độ trễ hiển thị trình duyệt (`596 ms` ở `run_pr15_browser.mjs`).
- [ ] Chạy giữ tải dài 30 phút / 8 giờ, 50 trình duyệt đồng thời, mốc khảo sát 1.000 thiết bị, và thử 2 bản sao gateway + Redis Pub/Sub (**T15, T18 dài hạn — chưa chạy**).

### PR10 · P0 trước khi phát hành · Chuyển dữ liệu, quay lui và bàn giao

1. **Chuẩn bị & Chuyển thử (T19)** — [x] Đã diễn tập migration tự động có cách ly (`run_migration_drill.mjs`): 6 bản ghi nguồn = 3 hợp lệ + 3 cách ly (2 vô chủ + 1 cửa sổ trộn), chạy lặp lần 2 cho 0 bản trùng, giữ nguyên 100% SQLite demo cũ.
2. **Sao lưu, khôi phục & chính sách xóa (T20)** — [x] Đã kiểm chứng `GET /api/v2/privacy/export` đúng phạm vi tenant và *(tại PR17)* diễn tập `pg_dump` → khôi phục sang container `postgres:16-alpine` sạch (`run_t20_backup_restore.mjs`: 9,7 MB, khớp 8/8 bảng, xác minh lại RLS `agrimind_app` 0 rò rỉ); [ ] Chưa cài job tự xóa dữ liệu hết hạn 7/90 ngày.
3. **Bàn giao & Phần cứng thật (G5)** — [x] Đã xuất báo cáo T00–T20 và PR11–PR17 tại `docs/testing/iot-v2/bao-cao-nghiem-thu.md`; [ ] Chưa kiểm chứng phần cứng ESP32 thật (`T16`) và chưa chuyển chính thức sang hạ tầng Internet/TLS sản xuất.

### PR11–PR17 · Đợt sửa lỗi độc lập sau rà soát Codex (23/12/2026)

Chi tiết đầu việc, lệnh kiểm thử và bằng chứng xem tại [05-ke-hoach-sua-loi-gemini.md](05-ke-hoach-sua-loi-gemini.md) và [bao-cao-nghiem-thu.md](../../testing/iot-v2/bao-cao-nghiem-thu.md):

- [x] **PR11 (P0 · R01, R06):** Bất biến cửa sổ đã chốt + `[start, end)` + loại lệch đồng hồ tương lai + upsert PostgreSQL nguyên tử `003_window_revisions_and_checkpoints.sql` + đối chiếu DB thử (`review_late_pg.ps1` đạt `60 / 30.0`, `review_stream_cases.py` đạt `600` mẫu).
- [x] **PR12 (P0 · R02, R04, R05):** Khóa cảnh báo theo liên kết + đóng `BINDING_CHANGED` + bỏ cache 15s + tách `window_key` & `is_partial` + xả toàn bộ phạm vi cũ và luồng im lặng (`review_stream_cases.py` 5/5, `test_v2_engine.py` đạt).
- [x] **PR13 (P0 · R03):** Hàng đợi gửi bù MQTT/HTTPS/ESP32 có giới hạn, giữ nguyên payload, tách `409` xung đột & lỗi vĩnh viễn, sửa cURL giờ UTC thật, đo riêng `receivedEffectiveHz` vs `deviceEffectiveHz` (`review_mqtt_ack.py` đạt `120 / 121 / 2`, `test_pr13_retry.py` 5/5 đạt).
- [x] **PR14 (P0 · T09):** Checkpoint PG `stream_checkpoints` + commit thủ công sau flush + `OrderedDedupSet` + DLQ `telemetry.dlq.v2` (`test_t09_recovery.py` + restart container thật đạt).
- [x] **PR15 (Web):** Sửa race chuyển thiết bị nhanh (`deviceId + selectionToken`), tải bù khi reconnect WS, suy giảm trực tiếp `ONLINE -> LAGGING -> OFFLINE` (`run_pr15_browser.mjs` + `run_browser_t13.mjs` đạt trên HTTP/WS loopback; chưa thử 2 gateway và TLS thật).
- [x] **PR16 (AI/RAG):** Phân tách rõ LLM tắt vs gọi LLM, kiểm thử mock LLM / timeout / hủy quyền giữa chừng / rate limit theo tenant (`test_rag_v2_isolation.py` 5/5 đạt) + bảng phân định Fuzzy & PyTorch (`manifest-quyen.md`).
- [x] **PR17 (T18–T20):** Nâng cấp `run_load_1hz.mjs` đối soát chặt 4 tập ID + chạy `run_t20_backup_restore.mjs` (`pg_dump` → restore DB sạch + xác minh RLS đạt). Còn giữ trạng thái **chưa kiểm chứng** với giữ tải 30p/8h, 50 trình duyệt, 1.000 thiết bị, `T15` 2 gateway và phần cứng `T16`.

### PR18–PR27 · Các đợt củng cố độ tin cậy, AI thật từ trình duyệt & chuẩn bị vận hành (23/12/2026)

Chi tiết đầu việc, lệnh chạy và bằng chứng xem tại [06-ke-hoach-gemini-sau-pr17.md](06-ke-hoach-gemini-sau-pr17.md), [07-ke-hoach-gemini-sau-pr22.md](07-ke-hoach-gemini-sau-pr22.md) và [bao-cao-nghiem-thu.md](../../testing/iot-v2/bao-cao-nghiem-thu.md):

- [x] **PR18–PR22 (`2741ee5..fed5465`):** Đóng `R07–R10`, giảm checkpoint 600s từ 5,63 MB xuống 931 KB, xác minh 2 gateway sống `T15`, thử Ollama thật trên `agent-core`, kiểm chứng TLS 1.3 trên CA thử cục bộ và khôi phục DB + tiếp tục tính cửa sổ `T20`.
- [x] **PR23 (`5df273f` / `1384a15` · P0 · R11, R12):** Một cảnh báo hiệu lực/nhóm quy tắc (`CLOSE LEVEL_CHANGED` trước `OPEN` + phòng vệ tiền tố nhóm `saver_v2.py`), tách `ack_by`/`ack_at` khỏi `status`, chặn mẫu gửi bù cũ tạo cảnh báo tức thời và hiển thị `Dữ liệu cũ` + giờ đo trên Web & AI (`review_pr23_alert_pg.ps1`, `test_pr23_alerts.py`, `test_pr23_e2e_alerts.mjs` đầu cuối tới Chrome Dashboard đạt).
- [x] **PR24 (`e9584b3` / `996bcf0` · P0 · R13, R14):** Chống trùng theo khoảng seq `DeviceBootSeqDedup` per `(tenant, source, device, boot_id)` + chốt cửa sổ giờ cho thiết bị im lặng bằng đồng hồ xử lý (`is_partial=True`, `missing_data=True`) + tự nạp phân vùng sau restart dù 0 bản tin mới (`checkpoint v3` tương thích ngược `v1/v2`, giảm tiếp checkpoint 600s xuống `563 KB`). Đạt **4/4** `review_pr23_stream.py`, **29/29** `unittest`, T09 sống 2 phân vùng/2 worker `60/60`.
- [x] **PR25 (`9f6bab0` / `5351538` · P1 · AI thật từ Dashboard):** Cấu hình thử [compose.v2-ollama.override.yaml](../compose.v2-ollama.override.yaml), mã tương quan đầu cuối, thống nhất timeout theo chặng chỉ cho route AI, UX hai chặng (ảnh nhanh `129–260 ms` + giải thích Ollama `qwen2.5:7b` lạnh `66s`/nóng `40s`), nút Hủy, chặn phản hồi cũ ghi đè, thu hồi quyền giữa chừng `403`, và tắt LLM giữ ingest `202` + trả trực tiếp `186 ms`.
- [x] **PR26 (`ebcbec2` / `0fa0bc1` · P1 · Bộ đối soát phân trang hằng RAM & T18):** Phân trang keyset SQL (`load_reconciler_lib.mjs`, đã kiểm thử **250.000 sự kiện** trong `485 ms`), tối ưu sự kiện SQLite session & `workerPool` dưới 50 WS + 100 thiết bị, đạt `STRICT_ACCEPTANCE=1` 10 thiết bị (2 thứ tự), 100 thiết bị 15s (2 thứ tự) và **100 thiết bị 120s** (12.000 mẫu, 50 WS + 1 Chrome DOM thật: persist p95 `125/145 ms`, WS p95 `195/200 ms`, DOM p95 `565 ms`, cảnh báo `339 ms`). *(Chưa chạy: giữ tải 30 phút / 8 giờ, 50 Chrome thật đồng thời, 1.000 thiết bị.)*
- [ ] **PR27 (P1 · Điều kiện thử thực địa):** Đạt khôi phục DB sạch hậu PR24 (40,68 MB, 10/10 bảng, đối chiếu 100% khớp cảnh báo/cửa sổ/lịch sử/biên nhận với luồng liên tục), đếm thử lưu giữ không xóa (`autoPurgeEnabled=false`), TLS 1.3 CA cục bộ và hồi quy đủ `R01–R14`. **Còn mở (chưa chạy):** `T16` trên phần cứng ESP32 vật lý thật, TLS công khai Internet và bật xóa tự động sau khi chốt chính sách.

## Mẫu báo cáo sau từng PR

```text
PR và commit
Phạm vi chức năng bật / còn tắt
Tệp đã thay đổi và hợp đồng bị ảnh hưởng
Migration và cách quay lui
Lệnh đã chạy, môi trường, phiên bản và seed
Mã test | mong đợi | thực tế | đạt / lỗi / chưa chạy | bằng chứng đã che thông tin
Số đo và các giả định
Rủi ro còn lại, việc chưa làm và PR kế tiếp
```
