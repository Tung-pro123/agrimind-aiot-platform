# Danh mục Bề mặt Truy cập & Quyền (PR00 Manifest)

Mốc rà soát: `990bd78` · Ngày 23/12/2026. Mọi tài nguyên không nằm trong bảng hoặc chưa có phân loại phạm vi phải bị từ chối ở chế độ `MULTI_TENANT_MODE=true`.

## 1. HTTP Controllers (`Smurf/services/web-backend`)

| Bề mặt / Endpoint | Người gọi | Dữ liệu | Nguồn quyền | Phạm vi nhận | Trường nhạy cảm | Lưu giữ | Test | Trạng thái v2 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `GET /`, `GET /api/v1/health`, `GET /api/v2/health` | Công khai / Giám sát | Trạng thái DB, Kafka, PG | Không (không trả PII) | Công khai | Không | Không | T00, T01 | Bật (tối giản) |
| `POST /api/v1/auth/{login,register,logout}`, `GET /api/v1/auth/session` | Khách / Web | Phiên đăng nhập | Cookie `HttpOnly` + scrypt | Đúng phiên | `salt`, `digest`, token phiên (không trả ra) | 12h | T01, T13 | Bật + thêm `tenantId`, `permVersion` |
| `GET/POST/PATCH/DELETE /api/v1/admin/users*` | `ADMIN` | Tài khoản người dùng | Cookie + `role=ADMIN` | Quản trị nền tảng | Không trả `salt`/`digest`, không cấp quyền xem farm | Lâu dài | T01 | Bật (tách khỏi dữ liệu farm) |
| `GET/POST /api/v2/farms`, `/farms/:id/zones`, `/zones/:id/crop-cycles` | Chủ tài khoản | Trại, khu, vụ, hồ sơ cây | Cookie + RLS `tenant_id` | Đúng `tenant_id` | Không | Lâu dài | T01–T03, T14 | Mới (PR01–02) |
| `GET/POST/PATCH/DELETE /api/v2/iot/devices*` | Chủ tài khoản | Thiết bị UUID, mapping, credentials | Cookie + RLS `tenant_id` | Đúng `tenant_id` | `apiKey` chỉ hiện 1 lần khi tạo/rotate | Lâu dài | T01–T05 | Mới (PR02–03) |
| `POST /api/v2/iot/ingest` | Phần cứng HTTPS | Mẫu cảm biến | `X-Device-Key` (SHA-256) | Đúng `device_id` + `tenant_id` | `X-Device-Key` (cấm log) | 7 ngày raw (thử) | T04, T06, T08 | Mới (PR03) |
| `POST /api/v2/internal/mqtt-ingest` | Bridge MQTT nội bộ | Mẫu MQTT đã qua ACL | `X-Internal-Service-Token` + UUID | Đúng `device_id` + `tenant_id` | Service token | 7 ngày raw | T05, T06 | Mới (PR06) |
| `POST /api/v2/iot/devices/:id/{preview,test}` | Chủ tài khoản | Xem trước / mẫu thử `source=test` | Cookie + RLS `tenant_id` | Đúng `tenant_id` (tách `source=test`) | Không ghi vào `live` | 7 ngày | T04, T07 | Mới (PR03–04) |
| `GET /api/v2/iot/devices/:id/{status,logs}` | Chủ tài khoản | Nhịp thực 60s, trạng thái, biên nhận | Cookie + RLS `tenant_id` | Đúng `tenant_id` | Không chứa key | 7 ngày | T04, T08 | Mới (PR03–04) |
| `GET /api/v2/telemetry/{latest,history/:id,windows,alerts}` | Chủ tài khoản | Số đo, lịch sử, cửa sổ, cảnh báo | Cookie + RLS `tenant_id` | Đúng `tenant_id` + `source` | Không | 7d raw / 90d agg | T01–T04, T11–T12 | Mới (PR02, 05, 07) |
| `PATCH /api/v2/alerts/:id/ack` | Chủ tài khoản | Xác nhận cảnh báo | Cookie + RLS `tenant_id` | Đúng `tenant_id` | Không | 90 ngày | T03, T12 | Mới (PR07) |
| `GET/POST/PATCH /api/v2/{plans,tasks}*` | Chủ tài khoản | Kế hoạch tưới, phiếu kiểm tra | Cookie + RLS `tenant_id` | Đúng `tenant_id` | Không | Lâu dài | T01–T03 | Mới (PR02, 08) |
| `POST/GET /api/v2/rag/{ask,history,documents}` | Chủ tài khoản / `EXPERT` / `ADMIN` | Hỏi đáp RAG, tài liệu riêng & công khai | Cookie + `tenant_id` pre-filter | Công khai + tài liệu đúng `tenant_id` | Nội dung tài liệu riêng (cấm rò rỉ chéo) | Lâu dài | T03, T17 | Nâng cấp (PR08) |
| `GET/POST /api/v1/forum/*` | Người dùng / Chuyên gia / Admin | Bài đăng công cộng diễn đàn | Cookie | Nội dung chủ động công khai | Chỉ chụp snapshot khi người dùng chủ động gửi | Lâu dài | T03 | Bật (tách khỏi dữ liệu riêng) |
| Legacy `/api/v1/telemetry/*`, `/api/v1/devices`, `/api/v1/crops`, `/api/v1/plans*`, `/api/v1/tasks*`, `/api/v1/requests`, `/api/v1/agent-logs`, `/api/v1/agent/*`, `/api/v1/alerts*`, `/api/v1/ai/query`, `/api/v1/iot/*` | Web cũ / Demo | Dữ liệu demo 1 chủ | Ở `MULTI_TENANT_MODE=true`: định tuyến qua lớp tenant hoặc tắt (`410/403`) nếu chưa cách ly | Không rò rỉ dữ liệu chung | Không | Giữ nguyên cho bản demo cũ | T01, T03 | Rà soát & khóa ở PR02 |

## 2. Next.js Routes (`Smurf/services/web-frontend`)

| Route | Người gọi | Hành vi ở `MULTI_TENANT_MODE=true` | Test |
| --- | --- | --- | --- |
| `/login` | Khách | Đăng nhập / Đăng ký (`USER` -> tự tạo `tenant` riêng) | T01, T13 |
| `/`, `/live-sensors`, `/crops`, `/settings`, `/plans-tasks`, `/ai-insights`, `/knowledge` | Chủ tài khoản | Đọc `/api/v2/*`, WSS có scope, xóa sạch state/cache khi đổi tài khoản | T03, T10, T13 |
| `/api/simulation` | Chủ tài khoản | Ở `MULTI_TENANT_MODE=true` tách phiên mô phỏng theo `tenant_id` hoặc khóa `DEMO_CONTROLS=0` | T07 |
| `/admin/accounts` | `ADMIN` | Chỉ quản lý tài khoản; không hiển thị bất kỳ dữ liệu farm riêng nào | T01 |
| `/community`, `/community/[id]` | Đã đăng nhập | Chỉ hiển thị nội dung cộng đồng công khai | T03 |

## 3. WebSocket, Kafka Topics, Workers, CSDL & Kho AI

| Thành phần | Kênh / Bảng / Tệp | Phạm vi quyền | Test |
| --- | --- | --- | --- |
| WebSocket `/ws` | `TELEMETRY_V2`, `WINDOW_V2`, `ALERT_V2`, `DEVICE_STATUS_V2`, `AI_RESULT_V2` | Xác thực cookie + `perm_version` lúc nối, khi `subscribe`, và trước mỗi frame gửi ra; drop ngay sự kiện thiếu `tenant_id` | T10, T15 |
| Kafka Topics v2 | `telemetry.raw.v2`, `telemetry.zone.v2`, `telemetry.windows.v2`, `alerts.v2`, `ai.jobs.v2`, `ai.results.v2` | Partition key `tenant_id:source:device_id` (raw) hoặc `tenant_id:source:farm_id:zone_id` (zone); phân cách hoàn toàn khỏi `topic_raw` demo | T04–T12 |
| PostgreSQL (`agrimind_v2`) | `tenants`, `memberships`, `farms`, `zones`, `crop_cycles`, `crop_profiles`, `devices`, `device_bindings`, `device_zone_links`, `metric_mappings`, `device_credentials`, `ingest_receipts`, `telemetry_raw`, `outbox`, `latest_telemetry`, `telemetry_windows`, `alerts`, `plans`, `tasks`, `agent_runs`, `chat_sessions`, `documents`, `chunks`, `notifications`, `audit_events`, `rejected_events` | `tenant_id NOT NULL` + Composite FK + RLS `ENABLE/FORCE ROW LEVEL SECURITY` với role `agrimind_app` (`NOBYPASSRLS`) | T01, T02, T14 |
| Mosquitto TLS v2 | `agrimind/v2/devices/{device_uuid}/telemetry` (write) & `/ack` (read) | ACL per-device + TLS 8883; tắt anonymous | T05, T06 |
| `stream-engine` | `processor_v2.py`, `signals_v2.py`, `windowing_v2.py`, `watermark_v2.py` | Tách state theo `(tenant_id, source, farm_id, zone_id, device_id)` | T06, T09, T11, T12 |
| `database-saver` | Worker v2 derived-only | Chỉ ghi dẫn xuất (`windows`, `alerts`, `forecasts`, `plans`, `tasks`), không ghi trùng `telemetry_raw` | T08, T09 |
| `agent-core` (Multi-Agent + RAG) | `FarmStateStoreV2`, `RagStore` (`owner_tenant_id`), `SessionManager` (`tenant_id`) | Lọc `tenant_id` trước FTS5/TF-IDF, kiểm tra lại trước trả lời; hỗ trợ chế độ ghép dữ liệu khi LLM tắt và chế độ gọi LLM có giới hạn tải/timeout theo từng tenant | T17 |
| Local caches & SQLite demo | `smurf_database.sqlite`, `accounts.sqlite`, `iot_devices.sqlite`, `forum.sqlite`, `rag.sqlite` | Giữ nguyên làm dữ liệu demo/nguồn migration (không xóa) | T19, T20 |

## 4. Bảng phân định đầu vào / đầu ra cho Fuzzy Logic và AI Dự báo trên AgriMind v2 (PR16)

Hai nhánh dịch vụ kế thừa từ bản demo 1 chủ (`fuzzy-agent` dùng `scikit-fuzzy` và `ai-agent` dùng PyTorch) **đang giữ trạng thái TẮT hoàn toàn** trong `docs/engineering/compose.v2-test.yaml` vì chưa được tách khóa trạng thái theo `tenant_id`. Trước khi bật lại bất kỳ nhánh nào trên v2, dịch vụ đó phải tuân thủ đúng hợp đồng sau:

| Dịch vụ | Trạng thái trên v2 | Đầu vào bắt buộc (v2) | Khóa tách trạng thái & quyền | Đầu ra bắt buộc (v2) | Hành vi khi dịch vụ dừng / quá hạn |
| --- | --- | --- | --- | --- | --- |
| `fuzzy-agent` (Suy luận mờ) | **TẮT** trong `compose.v2-test.yaml` | Đọc `telemetry.windows.v2` (`TUMBLING_1M` / `SLIDING_10M`) + đọc `crop_profiles` theo `(tenant_id, zone_id, effective_from <= window_end)` | `(tenant_id, source, farm_id, zone_id, binding_version, crop_profile_version)` — cấm dùng ngưỡng cố định toàn cục | Ghi `ai.results.v2` (`model_name='fuzzy_v2'`, bắt buộc có `tenant_id`, `farm_id`, `zone_id`, `window_key`, `evidence_refs`) → lưu bảng `forecasts` có RLS | Đo cảm biến, lưu cửa sổ và cảnh báo quy tắc nhanh vẫn chạy bình thường, không gián đoạn |
| `ai-agent` (Dự báo PyTorch chuỗi thời gian) | **TẮT** trong `compose.v2-test.yaml` | Đọc cửa sổ đã chốt từ `telemetry.windows.v2` / truy vấn `telemetry_windows` theo đúng `tenant_id` và `device_id` | `(tenant_id, source, farm_id, zone_id, binding_version, device_id)` — cấm gộp chuỗi thời gian giữa các chủ hoặc giữa `source=live` và `source=test` | Ghi `ai.results.v2` (`model_name='pytorch_ts_v2'`, bắt buộc có `tenant_id`, `horizon_min`, `predicted_metrics`, `confidence`, `trained_window_range`) → lưu bảng `forecasts` có RLS | Không chặn luồng `telemetry.raw.v2` và `alerts.v2`; UI hiển thị rõ "Chưa bật dự báo AI trên môi trường đa người dùng" |
| `agent-core` `/api/v2/rag/*` (RAG & Hỏi đáp theo phạm vi) | **BẬT** trong `compose.v2-test.yaml` | Gọi nội bộ qua NestJS với `X-Internal-Service-Token`, `tenant_id`, `user_id`, `perm_version` và `farm_snapshot` lấy từ PostgreSQL RLS | Lọc trước `owner_tenant_id IS NULL OR owner_tenant_id = tenant_id`, giới hạn tốc độ & song song theo từng `tenant_id`, kiểm tra lại `perm_version` trước khi trả kết quả | Phân tách rõ `mode`: `grounded_deterministic_llm_off` (ghép dữ liệu + tài liệu khi LLM tắt), `llm_generated_grounded` (có gọi LLM), `llm_fallback_deterministic` (LLM quá hạn/lỗi) | Khi `agent-core` tắt hoặc LLM quá hạn: NestJS tự chuyển sang tổng hợp cục bộ có căn cứ từ PostgreSQL RLS; cảm biến & cảnh báo không ảnh hưởng |
