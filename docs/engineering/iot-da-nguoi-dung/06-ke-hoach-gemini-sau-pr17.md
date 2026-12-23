# AgriMind v2 · Kế hoạch tiếp theo sau PR17

**Mốc rà soát** — 23/12/2026, nhánh main tại `71d96eb`, sau khi tích hợp PR11–PR17. Xem [nghiệm thu của Gemini](../../testing/iot-v2/bao-cao-nghiem-thu.md) và [điều kiện T00–T20](04-nghiem-thu.md).

## Giao việc cho Gemini

> Hãy tiếp tục trên bản AgriMind v2 hiện tại. Đọc hết tệp này. Bắt đầu bằng cách chạy ba bài trong review_pr18_recovery.py và viết bài tích hợp cho ca trùng mã sự kiện PR19 trước khi sửa. Làm theo thứ tự PR18 → PR19 → PR20 → PR21 → PR22. Ưu tiên tính đầy đủ của dữ liệu trước khi mở rộng tải. Giữ các bài R01–R06 làm hồi quy. Dùng môi trường thử riêng, không thay đổi dữ liệu người dùng hay tự triển khai lên Internet. Giữ nguyên tiêu chí nghiệp vụ. Nếu cần thay bộ giả lập cho phù hợp giao diện mới, chứng minh test vẫn phát hiện lỗi ban đầu. Mỗi PR ghi commit, tệp sửa, lệnh, kết quả trước/sau, phần chưa chạy và cách quay lui. Cập nhật checklist và báo cáo theo bằng chứng. Nếu thiếu phần cứng hoặc LLM thật, tiếp tục các việc độc lập và ghi rõ giới hạn.

## Kết quả kiểm tra lại

| Phần | Kết quả ở mốc này |
| --- | --- |
| Hợp đồng, Stream Engine, TypeScript | 12/12 kiểm tra hợp đồng và 14/14 bài Python đạt. Cả hai web qua kiểm tra kiểu, chưa chạy lại bản build phát hành |
| R01–R06 | 5/5 ca stream bổ sung đạt. PostgreSQL tạm vẫn giữ 60 mẫu và trung bình 30% sau mẫu 90% đến muộn. Mất ACK đầu tiên cho 120 mẫu mới, 121 lượt phát, mẫu đầu được phát hai lần |
| PR13, Agent Core | PR13 đạt 5/5 khi dùng `python -X utf8`. Python mặc định trên máy Windows này lỗi in tiếng Việt qua cp1252. Agent Core đạt 224 bài, 4 bỏ qua, 1 cảnh báo. Chưa kiểm tra với LLM thật |
| T09 | Mở lại phần phục hồi. Ba bài mới thất bại khi giả lập lỗi PostgreSQL và phục hồi hai phân vùng. Bài restart bình thường đạt trước đó vẫn có giá trị |
| T06, T07, T08 | Có trường hợp hai biên nhận nhưng chỉ một hàng chờ phát. Cần kiểm thử tích hợp theo PR19 |
| T18 | [Kết quả Gemini 100 thiết bị](../../testing/iot-v2/load_100dev_15s.json) đủ 1.500 bản tin trong 15 giây, nhưng p95 phía gửi của B là 589 ms, cao hơn mục tiêu 500 ms. [596 ms trên trình duyệt](../../testing/iot-v2/pr15_browser_verification.json) là một lần đo riêng |

Lần này chạy lại các bài cục bộ bằng mã gắn chỉ đọc và PostgreSQL tạm. Chưa chạy lại toàn bộ E2E, tải dài, backup hay trình duyệt của Gemini. Chưa có bằng chứng dữ liệu đã thất thoát trên triển khai thật.

## PR18 · P0 · Bảo toàn trạng thái khi tiến trình gián đoạn

**Nơi sửa** — [đọc và ghi checkpoint](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py#L844), [vòng consumer](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py#L919), [migration 003](../../../Smurf/db/migrations/003_window_revisions_and_checkpoints.sql). Checkpoint là trạng thái tính toán đã lưu kèm vị trí đọc. Offset là vị trí bản tin trong từng phân vùng.

| Ca tái hiện trong [bộ thử mới](../../testing/iot-v2/review_pr18_recovery.py) | Đã quan sát | Tiêu chí sau sửa |
| --- | --- | --- |
| R07 · Lỗi đọc checkpoint | Lệnh SELECT gặp lỗi, worker vẫn bắt đầu từ trạng thái rỗng và ghi checkpoint mới | Phân biệt đọc thành công mà chưa có hàng với lỗi đọc. Lỗi đọc thì không xử lý tiếp hoặc ghi đè. Khôi phục đúng trạng thái sau khi kết nối lại |
| R08 · Lỗi ghi checkpoint | PostgreSQL rollback nhưng consumer vẫn xác nhận offset kế tiếp là 1 | Không được xác nhận Kafka hay cập nhật tiến độ RAM trước khi ghi bền vững thành công. Sau lỗi thử lại đúng lô hoặc khởi động lại từ mốc hợp lệ |
| R09 · Hai phân vùng | Mỗi thiết bị có 30 mẫu trước khởi động lại. Nạp trạng thái phân vùng thứ hai thay thế bộ nhớ phân vùng thứ nhất. Kết quả phút của thiết bị 0 chỉ còn 20/60, thiết bị 1 đủ 60 | Mỗi cặp topic và partition có trạng thái độc lập. Kết quả hai bên đều 60/60, không lệch khi thay thứ tự nhận |

- [x] Cho lỗi DB truyền về vòng xử lý (`_load_pg_checkpoint` / `_save_pg_checkpoint` rollback và ném lại ngoại lệ). Tạm dừng phân vùng lỗi (`consumer.pause` + `seek` có giới hạn `STREAM_DB_RETRY_MAX` và backoff), xóa trạng thái RAM biến đổi một phần trước khi thử lại. Kết quả phát lại giữ nguyên `window_key`/`dedup_key` nên chỉ có một hiệu ứng.
- [x] Quản lý `StreamEngineV2` độc lập theo `(topic, partition)` (`partition_engines`). Gắn `_PartitionRebalanceListener` dọn trạng thái cũ khi thu hồi phân vùng; chặn ghi đè offset cũ hơn bản đã lưu (`WHERE stream_checkpoints.last_offset <= EXCLUDED.last_offset` → `StalePartitionCheckpointError`); đối chiếu offset Kafka vs PG sau khởi động (`CHECKPOINT_BEHIND_KAFKA`).
- [x] Gắn phiên bản định dạng `version: 2` + `partition_scope` cho checkpoint mới, đọc tương thích ngược `version: 1` (không xóa checkpoint hiện hành).
- [x] Gắn bước xả cửa sổ thiết bị im lặng (`flush_idle`) vào đúng quy trình xác nhận Kafka `flush()` + `fut.get()` + lưu bền vững `stream_checkpoints` (`test_idle_flush_persists_checkpoint_so_restart_does_not_reemit`).
- [x] Kiểm tra JSON hợp lệ nhưng thiếu trường bắt buộc (`_validate_stream_event_v2`), định tuyến về DLQ `telemetry.dlq.v2` với `reason_code="MISSING_REQUIRED_FIELDS"` và danh sách trường thiếu mà không chặn bản ghi hợp lệ kế tiếp.
- [x] Đạt 3/3 `review_pr18_recovery.py`, 18/18 `unittest discover` (gồm 4 ca `test_pr18_consumer_loop.py`), và diễn tập 2 phân vùng / 2 worker đổi phân công trực tiếp trên Redpanda + PG (`test_pr18_live_2part.py`: cả 2 thiết bị đạt `60/60`, min/max/avg/trend & 4 cảnh báo khớp 100% luồng liên tục, 0 cảnh báo lặp — [pr18_evidence.json](../../testing/iot-v2/pr18/pr18_evidence.json)).

## PR19 · P0 · R10 · Mỗi mẫu hợp lệ phải có đúng một sự kiện chờ phát

**Bằng chứng mới** — [Ingest](../../../Smurf/services/web-backend/src/modules/v2/ingest-v2.service.ts) nhận diện mẫu theo tenant, nguồn, UUID thiết bị, boot và seq. Đã tái hiện lỗi trước sửa (`test_pr19_r10_collision.mjs`: `FAIL: Case 1a event_id collision: both=evt-3db4256b-boot01-1`; kiểm tra PG: 3.663 biên nhận / 3.662 `outbox`) và xác minh sau sửa.

- [x] Đã thêm kiểm thử tích hợp [test_pr19_r10_collision.mjs](../../../Smurf/tools/iot-v2-test/test_pr19_r10_collision.mjs) cho cả hai thứ tự `test → live` và `live → test`, hai thiết bị UUID khác nhau trùng 8 ký tự đầu, 2 yêu cầu đồng thời cùng mẫu, và phát lại HTTPS → MQTT + xung đột `409`.
- [x] Cấp `event_id = evt-${randomUUID()}` duy nhất khi tạo biên nhận mới; gửi lại cùng khóa nghiệp vụ `(tenant, source, device_id, boot_id, seq)` trả lại đúng `event_id` từ biên nhận; khác nội dung trả `409 Conflict`.
- [x] Bỏ `ON CONFLICT (event_id) DO NOTHING` ở `INSERT INTO outbox`, xác nhận `RETURNING id` đúng 1 hàng trong cùng giao dịch PostgreSQL; bất kỳ lỗi chèn outbox nào tăng chỉ số `outboxIntegrityErrors` và rollback toàn bộ giao dịch.
- [x] Cập nhật [run_load_1hz.mjs](../../../Smurf/tools/iot-v2-test/run_load_1hz.mjs): đối soát đầu vào theo khóa nghiệp vụ đầy đủ `(tenant|source|device_uuid|boot|seq)` rồi ánh xạ `event_id` máy chủ trả về sang `ingest_receipts`, `telemetry_raw`, `outbox` và WS (đếm đủ thiếu, thừa và trùng).
- [x] Đã lập báo cáo chỉ đọc dữ liệu lịch sử trên `agrimind_v2_test` cùng phương án sửa/quay lui trong [pr19_evidence.json](../../testing/iot-v2/pr19/pr19_evidence.json) (không tự phát lại vào luồng thật).
- [x] Đạt 100% `test_pr19_r10_collision.mjs` (Case 1a, 1b, 2, 3, 4) và E2E hai phiên độc lập (`run_acceptance_e2e.mjs` 12/12 đạt).

## PR20 · P1 · Đo đúng tốc độ và giảm chi phí lưu trạng thái

Kết quả đo trước/sau cho 10 thiết bị giả ở 1 Hz (`review_pr18_recovery.py --measure`): dung lượng checkpoint tại mốc 600 giây giảm từ **5,63 MB (`75,97 ms`)** xuống **0,93 MB (`12,53 ms`)** (**-83,5%**, nhanh hơn 6,1 lần).

- [x] Bổ sung đo thời gian chờ PG pool (`workerPool.waitMsP50/P95/P99`), thời gian giao dịch PG (`txLatencyMs`), tổng xử lý máy chủ (`serverPersistMs`), `outbox` và kích thước/thời gian serialize+ghi checkpoint; ghi đủ p50, p95, p99 cho cả A và B ([pr20_summary.json](../../testing/iot-v2/pr20/pr20_summary.json)).
- [x] Chuyển cửa sổ cố định (`TUMBLING_1M`, `HOURLY_1H`) sang bộ tích lũy tăng dần `O(1)` (`_acc_add_sample`) bảo toàn chính xác cả mẫu sai thứ tự, nén bộ đệm trượt `SLIDING_10M` còn `(ts, numeric_metrics)`, tối ưu PG pool (`workerPool max=32`, bỏ `COUNT(*)` outbox mỗi gói, bỏ query `device_bindings` thừa cho mẫu on-time, giãn cập nhật `last_used_at` 30s) mà giữ nguyên ACID/RLS.
- [x] Nâng cấp `run_load_1hz.mjs` sang lịch đơn điệu thực sự (ghi nhận `scheduleLagMsMax=15–16 ms`, `actualPacketsPerSec=105/s`, `missedScheduledPackets=0`), thử cả thứ tự `a_first` và đảo ngược `reverse` (B-trước), tách riêng `clientHttpRttMs` khỏi `serverPersistMs`.
- [x] Tách nhóm đánh giá `completeness`, `serverPersistLatency` (≤ 500 ms p95), `wsDeliveryLatency` (≤ 2s p95, ≤ 5s p99), `alertLatency` (mẫu bão #3 → `ALERT_V2` ≤ 2s) và thoát mã lỗi khi `STRICT_ACCEPTANCE=1` trượt bất kỳ mục tiêu nào.
- [x] Đạt `STRICT_ACCEPTANCE=1` cho 10 thiết bị và **100 thiết bị 15s** ở cả hai thứ tự: `a_first` (server persist p95 A=`91 ms`, B=`180 ms`; HTTP RTT p95 A=`240 ms`, B=`313 ms`; WS p95 A=`279 ms`, B=`274 ms`; cảnh báo=`233 ms`; đủ 100%) và `reverse` (server persist p95 A=`114 ms`, B=`89 ms`; cảnh báo=`137 ms`; đủ 100%).
- [ ] **Chưa chạy:** giữ tải 100 thiết bị + 50 trình duyệt thật trong 30 phút (180.000 mẫu danh nghĩa), 8 giờ và mốc khảo sát 1.000 thiết bị.

## PR21–PR22 · Các bước kiểm chứng còn thiếu (cập nhật 23/12/2026)

| Đợt | Phạm vi & Bằng chứng mới | Kết quả thực tế / Phần chưa kiểm chứng |
| --- | --- | --- |
| PR21 · T15, T17 | Đồng bộ đa gateway qua PostgreSQL `LISTEN/NOTIFY` (`agrimind_gateway_ctrl`) + `FOR UPDATE SKIP LOCKED` cho outbox; kiểm thử 2 gateway sống `18000` & `18001` ([pr21_evidence.json](../../testing/iot-v2/pr21/pr21_evidence.json)) + kiểm thử **Ollama cục bộ `qwen2.5:7b` thật** ([pr21_live_ollama_evidence.json](../../testing/iot-v2/pr21/pr21_live_ollama_evidence.json)) tách biệt với mock unit test; giữ `fuzzy-agent`/`ai-agent` tắt | **Đạt:** 2 gateway nhận đồng thời 5/5 mẫu (0 rò rỉ), thu hồi A trên GW1 lập tức cắt WS A trên GW2 (`1008`) & REST `403`, reconnect nhận tiếp mẫu mới; tạm dừng `agent-core-v2` vẫn ingest `202` và fallback trả số đo `74%`; **Ollama `qwen2.5:7b` thật** trả lời có căn cứ riêng biệt A/B (0 rò rỉ tài liệu A sang B) và fallback đúng khi timeout `0.001s` |
| PR22 · T16, T19, T20 | Xác minh TLS 1.3 HTTPS & WSS bằng CA thử cục bộ ([tls_https_wss_test_env.json](../../testing/iot-v2/pr22/tls_https_wss_test_env.json)); diễn tập `pg_dump` (13,7 MB) → khôi phục DB sạch → kiểm tra RLS → **tiếp tục nạp `stream_checkpoints` v2 tính cửa sổ 60/60 và ghi nhận biên nhận/outbox mới** ([t20_post_pr18_19_restore.json](../../testing/iot-v2/pr22/t20_post_pr18_19_restore.json)); chạy thử chỉ đếm lưu giữ không xóa ([retention_dry_run.json](../../testing/iot-v2/pr22/retention_dry_run.json)) | **Đạt** khôi phục + tiếp tục tính toán sau PR18–19, đếm thử lưu giữ (`autoPurgeEnabled=false`, 0 hàng bị xóa), và TLS 1.3 HTTPS/WSS môi trường thử (chặn client không tin cậy CA). **Chưa kiểm chứng:** phần cứng **ESP32 vật lý thật (`T16`)** (chưa có bo mạch gắn vào máy) và triển khai chứng chỉ TLS tên miền công khai Internet |

## Lệnh kiểm tra nhanh

PowerShell từ thư mục gốc, cần các image thử v2 và dependency frontend hiện có. Ba ca mới dự kiến thất bại tại `71d96eb`. Tùy chọn `--measure` chỉ đo cục bộ. Các bài cũ phải tiếp tục đạt.

```powershell
$root = (Resolve-Path .).Path
docker run --rm --network none -v "${root}:/review:ro" -w /review --entrypoint python agrimind_v2_test-stream-engine-v2 -B docs/testing/iot-v2/review_pr18_recovery.py
docker run --rm --network none -v "${root}:/review:ro" -w /review --entrypoint python agrimind_v2_test-stream-engine-v2 -B docs/testing/iot-v2/review_pr18_recovery.py --measure
docker run --rm --network none -v "${root}:/review:ro" -w /review --entrypoint python agrimind_v2_test-stream-engine-v2 -B docs/testing/iot-v2/review_stream_cases.py
docker run --rm --network none -v "${root}:/review:ro" -w /review/Smurf/services/ingestion-stream-engine --entrypoint python agrimind_v2_test-stream-engine-v2 -B -m unittest discover
node Smurf/tools/iot-v2-test/run_t00.mjs
python -X utf8 -B docs/testing/iot-v2/review_mqtt_ack.py
python -X utf8 -B Smurf/tools/iot-v2-test/test_pr13_retry.py
& .\docs\testing\iot-v2\review_late_pg.ps1
```

Lưu bằng chứng mới trong thư mục riêng theo PR và mốc mã, giữ lại báo cáo trước để so sánh. Các ca PR18 dùng vòng lặp thật với adapter giả. Khi thêm retry có giới hạn, cập nhật bộ giả lập để kiểm tra cả lỗi kéo dài và hồi phục, tránh chạy lặp vô hạn.
