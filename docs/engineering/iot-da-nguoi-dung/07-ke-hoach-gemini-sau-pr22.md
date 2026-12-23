# AgriMind v2 · Bàn giao sau PR22

Mốc rà soát `fed5465` ngày 23/12/2026. Đọc cùng [bằng chứng PR18–PR22](../../testing/iot-v2/bao-cao-nghiem-thu.md) và [ma trận nghiệm thu](04-nghiem-thu.md). Các công việc dưới đây chưa triển khai.

## Prompt giao Gemini

> Tiếp tục trên bản AgriMind v2 hiện tại. Đọc toàn bộ tệp này. Chạy trước hai bộ thử PR23 ở cuối tệp. Sửa PR23 và PR24 trước, giữ R01–R10 làm kiểm thử hồi quy. Sau đó làm PR25–PR27 theo các tiêu chí bên dưới. Không nới điều kiện kiểm thử để báo đạt. Nếu đổi giao diện nội bộ, cập nhật bộ thử nhưng giữ nguyên ca nghiệp vụ và minh chứng trước/sau. Không xóa dữ liệu cũ hay thử trên môi trường thật. Mỗi PR ghi lại commit, tệp đã sửa, lệnh, kết quả, giới hạn và cách quay lui. Cập nhật README, danh sách công việc, ma trận T00–T20 và báo cáo theo đúng mức đã kiểm chứng. Khi thiếu phần cứng, tiếp tục các bài độc lập.

## Kết quả đã kiểm tra

- Chạy lại độc lập trên mã nguồn hiện tại. Hợp đồng Node 12/12, Stream Engine 18/18, nhóm R01–R06 gồm 5/5 ca stream, thử PostgreSQL với mẫu muộn và thử mất ACK đều đạt. Bộ PR13 đạt 5/5. Ba ca phục hồi PR18 đạt 3/3. Agent Core đạt 224 bài, bỏ qua 4, một cảnh báo. TypeScript cả hai web đạt kiểm tra kiểu. Chi phí lưu trạng thái 10 thiết bị sau 600 giây giả lập còn khoảng 0,93 MB JSON so với 5,63 MB trước đó.
- Đối chiếu tệp bằng chứng của Gemini, chưa chạy lại toàn bộ hệ thống trong lượt này. [R10](../../testing/iot-v2/pr19/pr19_evidence.json) đã có kiểm thử tích hợp, [thử tải ngắn](../../testing/iot-v2/pr20/pr20_summary.json) đạt ở hai thứ tự gửi, [hai gateway](../../testing/iot-v2/pr21/pr21_evidence.json), [Ollama](../../testing/iot-v2/pr21/pr21_live_ollama_evidence.json), [TLS cục bộ](../../testing/iot-v2/pr22/tls_https_wss_test_env.json) và [tiếp tục sau khôi phục DB](../../testing/iot-v2/pr22/t20_post_pr18_19_restore.json) có báo cáo riêng. Không yêu cầu làm lại từ đầu.
- Mở lại phạm vi T06, T09, T11, T12 cho bốn ca mới bên dưới. Đây là lỗi tái hiện trên dữ liệu giả. Chưa có kết luận về thiệt hại trên dữ liệu vận hành.

## PR23 · P0 · Cảnh báo đúng trạng thái và đúng thời điểm

**R11 — Cảnh báo cũ vẫn mở khi chuyển mức.** Đã chạy [bộ xử lý](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py#L255) và [hàm lưu thật](../../../Smurf/services/database-saver/saver_v2.py#L250) trên PostgreSQL 16 tạm. Gửi ba mẫu mưa, ba mẫu bão, hai mẫu bình thường. Kết quả lần lượt là `OPEN RAIN`, `OPEN STORM`, `CLOSE STORM`. Đọc DB sau cùng vẫn thấy `RAIN OPEN`.

- [x] Định nghĩa một trạng thái đang có hiệu lực cho mỗi nhóm quy tắc, phạm vi gán thiết bị và nguồn. Khi mức mới đủ mẫu xác nhận, kết thúc mức trước với lý do chuyển mức (`LEVEL_CHANGED`) và mở mức mới theo thứ tự xác định (`CLOSE` trước `OPEN` + phòng vệ tiền tố nhóm trong `saver_v2.py`). Giữ lịch sử và ghép bằng chứng `evidence_json` từng lần chuyển (`5df273f` / `1384a15`).
- [x] Đồng bộ engine, saver, API, WSS, giao diện (`MultiTenantDashboard.tsx`) và dữ liệu đưa vào AI (`rag_v2.py`, `v2.controller.ts`). Tách riêng `ack_by`/`ack_at` (xác nhận đọc) khỏi `status` (`OPEN`/`CLOSED`); đã kiểm tra cả khi đã ACK, khi phát lại thông điệp, khi restart giữa hai thao tác và khi đổi khu (`test_pr23_alerts.py`, `test_pr23_e2e_alerts.mjs`).
- [x] Thử cả hai hướng mưa ↔ bão, điều kiện đất khô ↔ quá ẩm, đổi ngưỡng giữa chuỗi (`test_pr23_alerts.py`). Chưa đủ 3 mẫu không nâng mức; sau hồi phục còn **0 cảnh báo đang mở**. Đã kiểm toán chỉ đọc bảng `alerts` trên `agrimind_v2_test` trước khi nâng cấp: `3 CLOSED`, `17 OPEN`, **0 nhóm mâu thuẫn** có >1 cảnh báo mở cùng thiết bị/khu (không sửa/xóa hàng cũ).

**R12 — Mẫu gửi bù cũ có thể tạo cảnh báo tức thời.** Ba mẫu bão đo cách nhau một giây, mỗi mẫu đến máy chủ trễ một giờ. Khi bắt đầu luồng mới, engine vẫn phát `OPEN STORM`. Mốc thời gian tương đối giữa các mẫu không thể tự xác định độ mới so với hiện tại.

- [x] Tách điều kiện nhập lịch sử/thống kê khỏi độ mới kích hoạt cảnh báo trực tiếp (`max(live_alert_max_age_sec=300s, sample_interval_sec*10)` tính theo `event_time`, `received_at` và đồng hồ xử lý có hỗ trợ `clock=` giả cho test); giữ tái dựng lịch sử khi khôi phục mà không phát lại cảnh báo cũ.
- [x] Dữ liệu quá cũ không mở, đóng, tăng bộ đếm hay đổi trạng thái cảnh báo trực tiếp (`stale_alerts_suppressed`). Web (`isStale`, nhãn `Dữ liệu cũ`, `Đo lúc: ...`) và AI (`DỮ LIỆU CŨ`, `event_time`) hiển thị rõ; đã thử trước mẫu mới, xen giữa mẫu mới và sau khi mở bão — 3 mẫu mới hợp lệ vẫn mở đúng 1 cảnh báo.
- [x] Đã cập nhật các bộ thử dùng mốc thời gian cũ (`test_v2_engine.py`, `test_t09_recovery.py`, `test_pr18_live_2part.py`) sang truyền đồng hồ giả/mốc UTC tươi rõ ràng mà không tắt kiểm tra độ mới.

**Điều kiện đóng PR23 (Đạt)** — `review_pr23_stream.py` (2 ca PR23 đạt), `review_pr23_alert_pg.ps1` đạt (`[('RAIN', 'CLOSED'), ('STORM', 'CLOSED')]`), bổ sung kịch bản đầu cuối HTTP → Stream → PG → WSS → Chrome Dashboard & AI (`test_pr23_e2e_alerts.mjs`, bằng chứng [pr23_e2e_evidence.json](../../testing/iot-v2/pr23/pr23_e2e_evidence.json)).

## PR24 · P0 · Chống đếm lặp và đóng cửa sổ khi mất kết nối

**R13 — Bản tin phát lại bị đếm thêm sau khi đầy bộ nhớ chống trùng.** Đưa 100 thiết bị vào cùng một engine trong 201 giây, phát lại đúng mẫu đầu của thiết bị 0 rồi tiếp tục đến đủ 250 mẫu duy nhất cho thiết bị này. Cửa sổ giờ trả **251 thay vì 250**. [Bộ nhớ hiện tại](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py#L487) giới hạn 20.000 khóa. Đây là phát lại tại consumer, khác với gửi lại qua API đã có biên nhận.

- [x] Thay `OrderedDedupSet` 20.000 khóa toàn cục bằng `DeviceBootSeqDedup` lưu danh sách khoảng số thứ tự liên tiếp `[[lo, hi], ...]` tách theo `(tenant_id, source, device_id, boot_id)` trong cả `CapabilitySignalDetectorV2` và `ScopedWindowManagerV2` (`e9584b3` / `996bcf0`). Không bỏ mẫu hợp lệ đến sai thứ tự (`seq < max_seq`) và không đẩy mất `seq=0` khi 100+ thiết bị đẩy >20.000 mẫu.
- [x] Ghi trạng thái `seq_dedup` vào checkpoint `version: 3` (tương thích ngược đọc/nâng cấp tại chỗ từ `v1`/`v2`), đã kiểm thử restart, đổi phân vùng, nhiều `boot_id` trên 1 thiết bị, 2 thiết bị cùng tên khác chủ (`test_pr24_dedup_and_idle.py`).
- [x] Đã đối chiếu lượt có phát lại sau 100 thiết bị x 201s với lượt đối chứng không phát lại: khớp 100% số mẫu (`250`), trung bình, xu hướng và cảnh báo. Đo RAM & checkpoint: 10 thiết bị @ 600s giảm tiếp còn **563 KB (10,82 ms)** (so với 931 KB ở PR20 và 5,63 MB trước PR20); 100 thiết bị @ 300s (30.000 mẫu) = **2,60 MB checkpoint**, RAM Python **11,47 MB** (đỉnh 16,70 MB).

**R14 — Thiết bị ngừng gửi khiến thống kê giờ chưa bao giờ chốt.** Gửi 10 mẫu đầu giờ rồi ngừng hẳn. Gọi [flush_idle_streams](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py#L695) sau 130 giây, 3.720 giây và một ngày. Có kết quả phút nhưng không có kết quả giờ.

- [x] Dùng đồng hồ xử lý `idle_wm = max(watermark, now_ts - delay_sec)` riêng từng luồng im lặng quá `idle_timeout_sec`; mất mạng ngắn 130s chỉ chốt phút, giữ mở giờ đang chạy; không dùng đồng hồ thiết bị A để chốt thiết bị B.
- [x] Phát đúng 1 cửa sổ giờ có `10` mẫu (`is_partial=True`, `missing_data=True`, không tự điền 0), dọn bộ đệm đã hết hạn và lưu checkpoint sau khi phát. Bổ sung tự nạp checkpoint các phân vùng được gán khi chạy kiểm tra im lặng trong `run_stream_engine_v2()` để vẫn chốt giờ sau restart dù có 0 bản tin mới ở mọi phân vùng.
- [x] Đạt **4/4** `review_pr23_stream.py`, `review_pr23_alert_pg.ps1`, `review_late_pg.ps1`, **29/29** `unittest discover`, `review_stream_cases.py` 5/5, `review_pr18_recovery.py` 3/3 và diễn tập sống T09 2 phân vùng / 2 worker với checkpoint v3 (`test_pr18_live_2part.py`, 60/60 cả hai phân vùng, bằng chứng [pr24_evidence.json](../../testing/iot-v2/pr24/pr24_evidence.json)).

## PR25 · P1 · Kiểm tra AI thật từ giao diện

[Thử Ollama](../../../Smurf/tools/iot-v2-test/test_pr21_live_ollama_rag.py#L42) dùng FastAPI TestClient và timeout 90 giây. Bằng chứng ghi nhận hai lượt mô hình mất 51,972 và 21,123 giây. [NestJS](../../../Smurf/services/web-backend/src/modules/v2/v2.controller.ts#L858) mặc định chờ 8 giây, [RAG](../../../Smurf/services/agent-core/api/rag_v2.py#L255) mặc định chờ 15 giây. Cấu hình Compose thử mặc định tắt LLM. Đây là khoảng trống kiểm chứng, chưa tái hiện lỗi từ trình duyệt.

- [x] Bổ sung cấu hình thử riêng [compose.v2-ollama.override.yaml](../compose.v2-ollama.override.yaml) bật Ollama cục bộ (`qwen2.5:7b`) mà giữ nguyên `compose.v2-test.yaml` mặc định `LLM_PROFILE=disabled`. Đã đo thật từ trình duyệt Chrome không giao diện qua **Dashboard → NestJS → Agent Core → Ollama → Dashboard** với mã tương quan (`test_pr25_dashboard_ollama_e2e.mjs`, bằng chứng [pr25_dashboard_ollama_evidence.json](../../testing/iot-v2/pr25/pr25_dashboard_ollama_evidence.json)): khởi động lạnh (ảnh nhanh số đo **`129 ms`**, LLM hoàn tất **`66.054 ms`**, 3 trích dẫn, 0 rò rỉ), lượt nóng (ảnh nhanh **`260 ms`**, LLM **`40.206 ms`**, 3 trích dẫn); báo cáo đã lọc sạch nội dung tài liệu riêng.
- [x] Thống nhất thời gian chờ từng chặng chỉ trên route AI (`fastOnly`: NestJS 8s / trình duyệt 9s; giải thích LLM: mã mặc định RAG 65s / NestJS 75s / override Ollama 90s / 95s / trình duyệt 80s — không kéo dài timeout toàn ứng dụng). Giao diện hai chặng hiện ngay số đo trực tiếp, trạng thái đang chờ, nút **Hủy** (`AbortController`), nút **Chỉ xem số đo**, dự phòng quá hạn giữ số đo trực tiếp và chặn phản hồi câu hỏi cũ ghi đè câu mới/phiên mới (`9f6bab0` / `5351538`).
- [x] Đã kiểm thử 2 người dùng hỏi Ollama đồng thời trong lúc thu hồi quyền A giữa chừng (A nhận **HTTP `403`**, B vẫn hoàn tất **`201` `llm_generated_grounded`** với 3 trích dẫn và 0 rò rỉ) và tắt Ollama về `LLM_PROFILE=disabled` (ingest vẫn `202`, AI trả trực tiếp `186 ms`). Giữ `fuzzy-agent`/`ai-agent` tắt (`0` container chạy).

## PR26 · P1 · Chuẩn bị bài tải dài trước khi chạy

[Bộ phát tải](../../../Smurf/tools/iot-v2-test/run_load_1hz.mjs#L58) đang lấy ba mảng UUID qua một lần gọi có giới hạn 64 MiB. Trong 8 giờ ở 100 thiết bị 1 Hz, riêng A chiếm 80% tức 2.304.000 mẫu. Chỉ tính 36 ký tự mỗi UUID của một mảng đã là 82.944.000 byte. Đối soát cuối bài có nguy cơ thất bại dù ứng dụng vẫn chạy tốt.

- [x] Xây [load_reconciler_lib.mjs](../../../Smurf/tools/iot-v2-test/load_reconciler_lib.mjs) và nâng cấp [run_load_1hz.mjs](../../../Smurf/tools/iot-v2-test/run_load_1hz.mjs): phân trang keyset SQL (`LIMIT 5000`) theo `(tenant_id, boot_id, seq_range)`, giải phóng ngay từng lô khỏi RAM sau đối soát, dùng `LatencyHistogram` hằng RAM, `Set` promise tự dọn, log sai lệch giới hạn 50 mẫu và checkpoint/resume JSON (`ebcbec2` / `0fa0bc1`). Đã kiểm thử riêng bộ đối soát trên **250.000 sự kiện** ([reconciler_250k_scale_test.json](../../testing/iot-v2/pr26/reconciler_250k_scale_test.json): 50 lô, 302 trang, `485 ms`, phát hiện chính xác lỗi chèn).
- [x] Kiểm đủ thiếu/thừa/lặp trên `ingest_receipts`, `telemetry_raw`, `outbox` và WS; tách gửi lại HTTP hợp lệ khỏi trùng nghiệp vụ; bật kiểm tra nghiêm ngặt cả độ trễ lịch gửi (`scheduleLag p95 <= 250 ms`), đủ dữ liệu, server persist, WS và **DOM trình duyệt Chrome tách riêng** (`browserDomLatencyMs`). Đã tối ưu điểm nghẽn thật đo được dưới 50 WS + 100 thiết bị (SQLite session trên event loop & 2 lần mượn `workerPool`/request): hạ `serverPersist p95` từ `1.075 ms → 125–170 ms`, `WS p95` từ `2.475 ms → 155–250 ms`, `Chrome DOM p95` từ `5.374 ms → 429–1.511 ms`.
- [ ] *Đạt mốc ngắn & 120s; **CHƯA CHẠY** 30 phút / 8 giờ / 50 trình duyệt Chrome thật / 1.000 thiết bị:* Đã đạt `STRICT_ACCEPTANCE=1` với 10 thiết bị (2 thứ tự), 100 thiết bị 15s (2 thứ tự, 50 WS + 1 Chrome DOM) và chạy duy trì **100 thiết bị x 120s** (12.000 mẫu, 2 lô 60s, 50 WS + 1 Chrome DOM: 100% đủ, 0 rò rỉ, server persist p95 A=`125 ms`/B=`145 ms`, WS p95 `195/200 ms`, DOM p95 `565 ms`, cảnh báo `339 ms`, outbox tồn=`0`, tốc độ tăng PG đo thực tế `32,7 MB/phút` ≈ `1,96 GB/giờ` ≈ `15,3 GB/8 giờ`, bằng chứng [pr26_summary.json](../../testing/iot-v2/pr26/pr26_summary.json)). Chưa đủ thời gian/RAM đơn máy để chạy 30 phút (180.000 mẫu), 8 giờ (2.880.000 mẫu) hay 50 tiến trình Chrome thật đồng thời.

## PR27 · P1 · Điều kiện triển khai thử thực địa

- [ ] **CHƯA CHẠY (thiếu phần cứng vật lý):** T16 trên ESP32 thật. Chưa có bo mạch ESP32 vật lý gắn kèm nên giữ nguyên trạng thái chưa chạy.
- [ ] **TLS cục bộ ĐẠT · TLS Internet CHƯA CHẠY:** Đã xác minh lại TLS 1.3 trên CA thử cục bộ (`127.0.0.1:18443`, `TLS_AES_256_GCM_SHA384`, chặn client không tin cậy CA, không mở cổng công khai). TLS tên miền công khai Internet & thiết bị ngoài mạng vẫn giữ trạng thái chưa chạy.
- [x] Đã diễn tập sao lưu `pg_dump` (40,68 MB) → khôi phục trên PostgreSQL 16 sạch sau PR24 (`test_pr27_restore_parity.mjs`, bằng chứng [t20_post_pr24_restore_parity.json](../../testing/iot-v2/pr27/t20_post_pr24_restore_parity.json)): khớp 10/10 bảng, 0 nhóm cảnh báo mâu thuẫn, RLS sạch, nạp checkpoint **v3** (`offset=23947`) đối chiếu song song bản khôi phục vs luồng liên tục đạt **100% khớp** cảnh báo (`OPEN RAIN → CLOSE RAIN LEVEL_CHANGED → OPEN STORM → CLOSE STORM RECOVERED`), cửa sổ phút (`60`) và cửa sổ giờ im lặng (`66`), kèm chèn mới `receipts`/`raw`/`outbox` sau khôi phục. Đếm thử chính sách lưu giữ chỉ đọc (`autoPurgeEnabled=false`, 0 hàng bị xóa — [retention_dry_run_pr27.json](../../testing/iot-v2/pr27/retention_dry_run_pr27.json)).

## Lệnh chạy nhanh từ thư mục gốc bằng PowerShell

```powershell
$root = (Resolve-Path .).Path
docker run --rm --network none -v "${root}:/review:ro" -w /review --entrypoint python agrimind_v2_test-stream-engine-v2 -B docs/testing/iot-v2/review_pr23_stream.py
& .\docs\testing\iot-v2\review_pr23_alert_pg.ps1
```

Trước khi sửa, dự kiến 4/4 bài Python thất bại và bài PG còn `RAIN OPEN`. Script PG dùng PostgreSQL 16 tạm, không mở cổng và tự dọn. Nếu migration thay đổi, cập nhật fixture. Chạy lại [các lệnh hồi quy R01–R10](06-ke-hoach-gemini-sau-pr17.md) và bài tích hợp liên quan. Lưu minh chứng mới theo PR, giữ báo cáo trước đó để đối chiếu.
