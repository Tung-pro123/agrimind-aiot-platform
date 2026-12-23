# AgriMind v2 · Kế hoạch sửa lỗi sau PR00–PR10

Ngày 23/12/2026. Đọc cùng [đánh giá độc lập](../../testing/iot-v2/ra-soat-doc-lap.md), [báo cáo nghiệm thu](../../testing/iot-v2/bao-cao-nghiem-thu.md) và [ma trận T00–T20](04-nghiem-thu.md).

## Giao việc cho Gemini

> Tiếp tục trên thư mục AgriMind có đầy đủ các thay đổi v2. Đọc hết tệp này rồi thực hiện lần lượt PR11–PR14. Chạy các lệnh ở mục kiểm thử trước và sau từng đợt. Ưu tiên R01 vì đã tái hiện được sai số liệu lưu trong PostgreSQL. Giữ nguyên thay đổi của người khác và dữ liệu cũ. Chỉ dùng môi trường thử tách biệt. Không xóa test, đổi dữ liệu kỳ vọng để né lỗi, bỏ qua assertion hoặc tắt tính năng để báo đạt. Khi thay giao diện nội bộ, chỉnh bộ thử cho đúng giao diện, giữ nguyên hành vi cần kiểm chứng. Sau khi đạt các điều kiện bên dưới, tiếp tục PR15–PR17. Mỗi đợt bàn giao tệp sửa, kết quả thực tế, phần chưa chạy, migration nếu có và cách quay lui. Cập nhật README, 03-cong-viec và báo cáo nghiệm thu bằng liên kết bằng chứng mới. Không tự triển khai lên môi trường thật.

**Kiểm tra trước khi sửa.** HEAD local và HEAD GitHub đều là `990bd78` lúc rà soát. Nhiều tệp v2 đang chưa commit, gồm cả tệp chưa được Git theo dõi. Dùng đúng thư mục làm việc có `src/v2_engine.py`, `saver_v2.py`, các module v2, migration và bộ thử. Nếu nhận việc trên máy khác, cần đồng bộ cả phần thay đổi v2 trước. Không đặt lại thư mục làm việc về HEAD. Khi lưu phiên bản, rà danh sách tệp để loại khóa, dữ liệu cá nhân và dữ liệu vận hành.

## Kết quả kiểm tra lại trước khi giao

| Nội dung | Kết quả độc lập | Quyết định |
| --- | --- | --- |
| Hợp đồng T00 và test Stream Engine cũ | 12/12 kiểm tra Node, 10/10 bài Python đạt | Giữ làm kiểm thử hồi quy |
| [5 bài bổ sung](../../testing/iot-v2/review_stream_cases.py) | 0/5 đạt. Tái hiện R01, R02, R04, R05, R06 | Mở lại G3 phần stream và hồ sơ |
| [Ghi và đọc PostgreSQL thật trong container tạm](../../testing/iot-v2/review_late_pg.ps1) | 60 mẫu có trung bình 30%. Sau một mẫu 90% đến muộn, DB lưu **60 mẫu, trung bình 90%** | R01 đã xác minh đến DB. Đợt trước chỉ suy luận từ SQL |
| [Mẫu Python MQTT sinh trên giao diện](../../testing/iot-v2/review_mqtt_ack.py) | Làm mất ACK ứng dụng đầu tiên, các bản tin tiếp theo được xác nhận. Sau 120 giây giả lập có 120 mẫu, 120 lần gửi, mẫu đầu được gửi đúng 1 lần | Mở lại G2 phần gửi bù R03 |
| G1, G4, G5 | Chưa chạy lại toàn bộ E2E, kiểm thử trình duyệt, tải dài, phần cứng và phục hồi | Bảo lưu kết quả có bằng chứng, chưa kết luận sẵn sàng phát hành |

Hai bài mới kiểm tra riêng đường engine → saver → PostgreSQL và hành vi mã mẫu khi không nhận ACK. Bài PostgreSQL dùng ba bảng từ migration 001, gọi hàm lưu thật và không chạy Kafka. Bài MQTT dùng bộ giả lập và không kết nối mạng. Chúng chưa thay thế thử nghiệm xuyên suốt.

## PR11 · P0 · R01 và R06 · Bảo toàn thống kê khi có dữ liệu muộn

**Tệp chính** — [v2_engine.py](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py), [saver_v2.py](../../../Smurf/services/database-saver/saver_v2.py), [003_window_revisions_and_checkpoints.sql](../../../Smurf/db/migrations/003_window_revisions_and_checkpoints.sql).

- [x] Chọn chính sách đơn giản cho lần sửa đầu: cửa sổ đã chốt giữ nguyên (`_closed_watermark`), mẫu muộn vẫn lưu ở `telemetry_raw`, có thống kê mẫu muộn (`late_dropped_from_closed`), vẫn đóng góp vào cửa sổ lớn hơn còn mở (`HOURLY_1H`), không phát lại cửa sổ 1 phút đã chốt chỉ từ mẫu vừa đến.
- [x] Thống nhất mọi cửa sổ theo khoảng nửa mở `[start, end)`. Kiểm thử biên tại giây `60, 600, 3600` (`test_v2_engine.py`, `review_stream_cases.py`: `600` mẫu cho `SLIDING_10M` @ 1 Hz). Loại mẫu đồng hồ tương lai vượt `+5` phút khỏi bộ đệm thống kê bình thường (`future_skew_rejected`).
- [x] Lưu nguyên tử `record_count`, `metrics_json`, `anomalies_json`, `revision`, `binding_version`, `is_partial` trong một giao dịch `SELECT ... FOR UPDATE` (`saver_v2.py`). Loại bỏ `GREATEST` ghép số đếm cũ với trung bình mới; phát lại giống hệt là `IDEMPOTENT`; bản cũ hơn hoặc cùng khóa khác nội dung được giữ nguyên bản gốc và ghi đối soát vào `rejected_events`.
- [x] Đã đối chiếu read-only `telemetry_windows` vs `telemetry_raw` trên `agrimind_v2_test` (0 hàng bị sai số do R01; sai khác ban đầu 57 vs 58 ở 1 phút đến từ 1 bản ghi `source='test'` tách đúng khỏi `source='live'`). Không sửa dữ liệu thật.
- [x] Đã kiểm thử phát lại cùng bản tin ở offset khác, bản tin cũ sau bản mới (`test_t09_recovery.py`) và kiểm chứng PostgreSQL thật (`review_late_pg.ps1`: `[(60, 30.0)]` trước và sau mẫu muộn 90%). Đã tạo migration `003_window_revisions_and_checkpoints.sql` áp dụng không phá hủy lên `postgres-v2` (có phương án quay lui trong báo cáo nghiệm thu).

## PR12 · P0 · R02, R04, R05 · Đổi khu, đổi hồ sơ và dọn trạng thái

**Tệp chính** — [v2_engine.py](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py), [ingest-v2.service.ts](../../../Smurf/services/web-backend/src/modules/v2/ingest-v2.service.ts).

- [x] Đưa `(tenant_id, source, farm_id, zone_id, binding_version, device_id, family)` và `rule_ver` vào khóa đếm xác nhận; tách khóa khử trùng theo tenant. Khi đổi khu (`ZA -> ZB`), đóng cảnh báo mở khu cũ với `close_reason='BINDING_CHANGED'` (không ghi hồi phục giả, không mang chuỗi đếm sang khu mới hoặc khi quay về ZA).
- [x] Loại bỏ cache nhóm 15 giây trong `_resolve_profile`; chỉ cache khoảng lịch sử đã đóng `[effective_from, effective_to)`, bổ sung `invalidate_profile_cache`, đạt chuỗi `1, 2, 2` tại giây `1, 6, 16` (`review_stream_cases.py`) và trường hợp chưa có hồ sơ rồi mới tạo (`None -> v1` trong `test_v2_engine.py`).
- [x] Tách `window_key` và lưu DB theo `b{binding_version}:p{crop_profile_version}`; đánh dấu `is_partial=true` chính xác cho các cửa sổ bị chia tách giữa phút (`ZA=2, ZB=58`) và `is_partial=false` ở phút sạch kế tiếp (`ZB=60`).
- [x] `flush_stream` đóng mọi phạm vi mở trước đó của cùng luồng thiết bị và dọn phạm vi rỗng; `flush_idle_streams` đóng riêng thiết bị im lặng theo đồng hồ từng luồng, không dùng đồng hồ người này đóng dữ liệu người khác.

## PR13 · P0 · R03 · Gửi bù MQTT, HTTPS và ESP32

**Tệp chính** — [iotSnippets.ts](../../../Smurf/services/web-frontend/src/app/lib/iotSnippets.ts), [mqtt_bridge_v2.py](../../../Smurf/services/ingestion-stream-engine/src/mqtt_bridge_v2.py), [v2.controller.ts](../../../Smurf/services/web-backend/src/modules/v2/v2.controller.ts), [MultiTenantOnboardingHub.tsx](../../../Smurf/services/web-frontend/src/app/components/MultiTenantOnboardingHub.tsx).

- [x] Mẫu Python MQTT lưu hàng đợi chờ xác nhận có giới hạn (`OrderedDict`, `MAX_PENDING=300`) theo `(boot_id, seq)`, giữ nguyên `measured_at`/`metrics` khi gửi lại, đồng bộ callback `on_message`/`on_connect` bằng `threading.Lock()`, chờ đăng ký `/ack` thành công trước khi phát.
- [x] Đặt `ACK_TIMEOUT_SEC=5s`, backoff lũy thừa tối đa 30s, giới hạn `MAX_RETRY_PER_TICK=2` ưu tiên nhịp 1 Hz. Chỉ xóa khi nhận `ACCEPTED`/`DUPLICATE_IGNORED`. `mqtt_bridge_v2.py` và cả 3 mẫu MQTT/HTTPS/ESP32 tách rõ `409` (`CONFLICT` — không đếm như đã lưu), lỗi vĩnh viễn (`400/401/403/422`) và lỗi tạm thời (`429/5xx`).
- [x] Báo khoảng trống `dropped_gap_count` khi đầy hàng đợi, khôi phục gửi bù sau reconnect. Đã ghi rõ giới hạn bộ đệm RAM 30 mẫu trên giao diện web và trong mã mẫu ESP32.
- [x] Sửa cURL dùng giờ UTC động `$(date -u ...)` và `BOOT_ID`/`SEQ` mới; tách hiển thị **Kết nối mạng**, **Mẫu đã lưu DB**, **Outbox chờ**, **Tần suất thật theo giờ nhận máy chủ (`receivedEffectiveHz`)** và **Chu kỳ đo theo giờ thiết bị (`deviceEffectiveHz`)**.
- [x] Đạt `review_mqtt_ack.py` (`Samples: 120 publish calls: 121 attempts for first sample: 2`) và 5/5 kịch bản `test_pr13_retry.py` (mất mạng 30s, tràn hàng đợi, 409/422/401, 429/503). *(Ghi chú: T16 trên phần cứng ESP32 thật chưa chạy.)*

## PR14 · P0 · T09 · Phục hồi khi tiến trình bị gián đoạn

- [x] Lưu checkpoint trạng thái đầy đủ theo `(consumer_group, topic, partition_id)` gắn `last_offset` trong bảng PostgreSQL `stream_checkpoints` (`003_window_revisions_and_checkpoints.sql`).
- [x] Chuyển vòng đọc Kafka `v2_engine.py` sang `enable_auto_commit=False`, `acks='all'`, xác nhận `producer.flush()` + `fut.get()` + lưu `stream_checkpoints` trước khi `consumer.commit()`. Thay tập khử trùng set bằng `OrderedDedupSet` (FIFO có thứ tự).
- [x] Đã kiểm thử khởi động lại sau mẫu thứ 30 của phút và sau mẫu bão thứ 2 kèm gửi lại bản tin chưa commit và bản tin lỗi định dạng (`test_t09_recovery.py`, chuyển bản tin lỗi sang DLQ `telemetry.dlq.v2`, `saver_v2` bỏ qua poison pill và giữ nguyên giao dịch khi lỗi DB tạm thời), cùng kiểm chứng restart container thật trên `agrimind_v2_test` (`stream_checkpoints` giữ `offset=3660`).
- [x] Kết quả phục hồi khớp 100% với lần chạy liên tục về số mẫu, thống kê cửa sổ và đóng/mở cảnh báo, 0 cảnh báo lặp.

## PR15–PR17 · Hoàn tất các phần còn thiếu (cập nhật kết quả 23/12/2026)

| Thứ tự | Công việc và tiêu chí nghiệm thu | Trạng thái sau kiểm thử |
| --- | --- | --- |
| PR15 · Web, T10, T13, T15 | Ràng buộc lô dữ liệu biểu đồ theo `(deviceId, selectionToken)`, dọn hàng đợi ngay khi đổi thiết bị, tải bù lịch sử sau reconnect, suy giảm trực tiếp `ONLINE -> LAGGING -> OFFLINE` trên UI | **Đạt phần 1 gateway + trình duyệt thật** (`run_pr15_browser.mjs`: 0 điểm lẫn khi đổi thiết bị < 1s, reconnect bù `83,5%`, độ trễ hiển thị `596 ms`, suy giảm `Chậm -> Mất kết nối`; `run_browser_t13.mjs` đạt). **Chưa kiểm chứng:** 2 bản sao gateway + Redis (`T15`), HTTPS/WSS TLS thật (hiện chạy HTTP/WS loopback) |
| PR16 · AI, T17 | Phân tách rõ chế độ ghép dữ liệu khi LLM tắt vs gọi LLM thật có timeout/fallback, hủy khi mất quyền giữa chừng, giới hạn tốc độ/song song theo tenant; bảng đầu vào/đầu ra Fuzzy & AI dự báo (`manifest-quyen.md`), giữ nhánh cũ tắt | **Đạt bộ unit + E2E có mock LLM** (`test_rag_v2_isolation.py` 5/5 đạt + E2E T17 đạt). **Chưa kiểm chứng:** gọi mô hình LLM thật (Ollama/Gemini sống) trên stack v2 |
| PR17 · T18–T20 và G5 | Đối soát chính xác 4 tập ID (`nominal`, `accepted`, `persistedInPg`, `wsDeliveredUnique`) theo từng chủ kèm đếm trùng/lỗi; đo hiển thị trình duyệt; diễn tập `pg_dump` → DB PostgreSQL sạch & kiểm tra lại RLS | **Đạt mốc 15s (10 & 100 thiết bị 1 Hz, 100% đủ ID trên PG & WS, 0 rò rỉ)** và **đạt T20 `pg_dump`→restore DB sạch** (`run_t20_backup_restore.mjs`: 9,7 MB, khớp 8/8 bảng, RLS xác minh sạch). **Lưu ý SLO:** 100 thiết bị 80/20 có Tenant B ingest p95 = `589 ms` (> 500 ms trên Docker Windows 1 máy). **Chưa kiểm chứng:** tải 30 phút / 8 giờ, 50 trình duyệt thật, 1.000 thiết bị, phần cứng ESP32 thật (`T16`), job tự xóa dữ liệu hết hạn |

## Chạy kiểm thử và bàn giao

Chạy từng lệnh dưới đây từ gốc dự án trong PowerShell. Dùng image v2 đã build, PostgreSQL 16 Alpine, Python, Node và các dependency frontend. Các lệnh kiểm tra mới được thiết kế để báo lỗi trên bản hiện tại. Script PostgreSQL tạo container tạm riêng và tự dọn sau khi chạy.

```powershell
$root = (Resolve-Path .).Path
node Smurf/tools/iot-v2-test/run_t00.mjs
docker run --rm --network none -v "${root}:/review:ro" -w /review/Smurf/services/ingestion-stream-engine --entrypoint python agrimind_v2_test-stream-engine-v2 -B -m unittest discover -v
docker run --rm --network none -v "${root}:/review:ro" -w /review --entrypoint python agrimind_v2_test-stream-engine-v2 -B docs/testing/iot-v2/review_stream_cases.py
& .\docs\testing\iot-v2\review_late_pg.ps1
python -B docs/testing/iot-v2/review_mqtt_ack.py
```

Sau PR13 cần cả năm lệnh đạt. Kiểm tra thêm build frontend/backend và E2E hai tài khoản trên stack thử độc lập trước khi đóng G2, G3. Lưu kết quả vào `docs/testing/iot-v2/`, gồm mốc mã nguồn, lệnh, đầu vào, đầu ra, thay đổi DB và giới hạn. Bài chưa chạy phải có lý do. Nếu mã đã thay đổi giữa các lần chạy, nêu rõ lần nào áp dụng cho phiên bản nào.
