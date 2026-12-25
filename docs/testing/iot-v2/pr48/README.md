# PR48 · P1 · Đo dashboard đúng lúc AI đang xử lý (GS14)

- **Branch:** `feat/pr48-strict-concurrent-ai-dom` (merge `--no-ff` vào `main` cục bộ)
- **Mục tiêu:** Khắc phục triệt để **GS14** trong [`ra-soat-sau-pr45.md`](../ra-soat-sau-pr45.md):
  1. Lưu sổ phát độc lập đầy đủ cho từng bản tin (`tenant`, thiết bị, `boot_id`, `seq`, `event_id`, `measured_at`, `emittedAtMs`, `confirmedAtMs`) và lấy giờ kỳ vọng từ sổ phát (tuyệt đối không lấy `evidence.devices[0].event_time` từ chính phản hồi AI đang chấm).
  2. Dùng cửa sổ chờ riêng `[windowStartMs, windowEndMs]` cho từng câu của từng tài khoản, chỉ đếm tick DOM nằm **bên trong** cửa sổ chờ (bỏ hoàn toàn việc đệm 3,5 giây sau khi đã có câu trả lời); phản hồi nhanh hơn `5.000 ms` ghi rõ `INSUFFICIENT_OBSERVATION_WINDOW`; bổ sung ca mô phỏng chờ ≥ 5 giây, ca âm đóng băng DOM tới giây cuối (bắt buộc trượt) và ca âm sai giờ so với sổ phát (bắt buộc trượt).
  3. Đo `maxInterTickGapMs`, trực tiếp/gộp/quá hạn/thiếu; tách biệt **1 tiến trình Chrome với 2 ngữ cảnh** (`single_process_2_contexts`) và **2 tiến trình Chrome độc lập** (`two_independent_processes`); đo riêng thời gian người dùng thấy câu trả lời trên web (`webUiAnswerVisibleMs`) với thời gian gọi API từ Node (`nodeApiExplainMs`).
  4. Ghi số lần thật sự gọi mô hình tại **lớp gọi LLM** (`OpenAICompatClient.chat_invocations_total` → `llm_client_chat_invocations_total`) riêng với số lần gọi API hỏi đáp (`ask_api_requests_total`), thiếu số đo bắt buộc trượt (`MISSING_REQUIRED_METRIC`); tách ca kiểm tra định dạng CLI PR44 khỏi Docker để chạy ngoại tuyến hoàn toàn.

## 1. Thay đổi đã triển khai

1. **[`Smurf/services/agent-core/agent_core/llm/openai_compat.py`](../../../Smurf/services/agent-core/agent_core/llm/openai_compat.py)** & **[`rag_v2.py`](../../../Smurf/services/agent-core/api/rag_v2.py)** & **[`v2.controller.ts`](../../../Smurf/services/web-backend/src/modules/v2/v2.controller.ts)**:
   - Bổ sung bộ đếm an toàn đa luồng `chat_invocations_total` ngay tại `OpenAICompatClient.chat(...)` và endpoint nội bộ `GET /api/v2/rag/metrics` trả riêng `ask_api_requests_total`, `ask_fast_only_requests_total`, `ask_explain_requests_total`, `llm_router_attempts_total`, `llm_client_chat_invocations_total`, `llm_direct_success_total`, `llm_fallback_total`, `clarification_total`.
   - Proxy sang `GET /api/v2/metrics` dưới trường `aiRagMetrics`.
2. **[`Smurf/tools/iot-v2-test/test_pr45_concurrent_iot_browser_ai.mjs`](../../../Smurf/tools/iot-v2-test/test_pr45_concurrent_iot_browser_ai.mjs)** & **[`test_pr48_wait_window_unit.mjs`](../../../Smurf/tools/iot-v2-test/test_pr48_wait_window_unit.mjs)**:
   - Export hai hàm thuần `evaluateDomWaitWindow(...)` và `buildIndependentExpectedDevicesFromLedger(...)`.
   - Đẩy câu hỏi thật trực tiếp trên giao diện web Chrome (`ai-question-input` → `ai-submit-btn`) để đo `webUiAnswerVisibleMs` tách biệt với `nodeApiExplainMs`, hỗ trợ tạm dừng Stage-1/Stage-2 bằng CDP `Fetch.enable` (`PR48_SIMULATE_WAIT_MS=5500`) và hai ca âm `PR48_SIMULATE_DOM_FREEZE=1`, `PR48_SIMULATE_WRONG_TIME=1`.
   - Xuất kèm toàn bộ `primaryProbeLedger` và `browserTicksRaw` trong JSON để kiểm toán độc lập tính lại được kết quả.
3. **[`Smurf/tools/iot-v2-test/audit_boot_reconciliation.mjs`](../../../Smurf/tools/iot-v2-test/audit_boot_reconciliation.mjs)** & **[`test_pr44_audit_fixtures.mjs`](../../../Smurf/tools/iot-v2-test/test_pr44_audit_fixtures.mjs)**:
   - Bổ sung cờ `--pg-audit-file <json>` để kiểm tra định dạng CLI PR44 hoàn toàn ngoại tuyến không gọi `docker exec`.
4. **[`Smurf/tools/iot-v2-test/ai_eval_grader.mjs`](../../../Smurf/tools/iot-v2-test/ai_eval_grader.mjs)**:
   - Bỏ qua các dòng cảnh báo khu mở (`• [Khu A · HIGH · chưa xác nhận] ...`) trong `verifyPerProbeRowBindings` khi chấm câu trả lời có nhiều đầu dò cùng khu.

## 2. Kết quả kiểm thử sau khi sửa

| Hạng mục | Cấu hình / Lệnh | Kết quả thực tế | Bằng chứng |
| --- | --- | --- | --- |
| PR44 CLI ngoại tuyến (0 Docker) | `node Smurf/tools/iot-v2-test/test_pr44_audit_fixtures.mjs` | **PASS** (14 fixture + CLI `--pg-audit-file` lưu JSON trước khi thoát `exit=1`, `exit=0`) | Output trực tiếp |
| Unit cửa sổ chờ & sổ phát | `node Smurf/tools/iot-v2-test/test_pr48_wait_window_unit.mjs` | **PASS** (`INSUFFICIENT_OBSERVATION_WINDOW`, 5,5s mượt, đóng băng giây cuối FAIL, sổ phát độc lập, `exit=0`) | Output trực tiếp |
| **Run 01** (1 Chrome · 2 ngữ cảnh · chờ 5,5s) | `PR45_AI_MODE=simulated_wait_5s CHROME_TOPOLOGY=single_process_2_contexts PR48_SIMULATE_WAIT_MS=5500` | **PASS (`exit=0`)** · `260/260` mẫu · `pureTelemetryAskDelta=0`, `pureTelemetryLlmLayerDelta=0`, `entireRunAskApiDelta=6`, `entireRunLlmLayerDelta=0` · `webUiMs=5.925/5.926 ms` vs `nodeApi=48/55 ms` · `waitWinA/B`: `CONTINUOUS_VERIFIED` (`6` tick trong cửa sổ, `maxGapMs=1.005/1.002 ms`, `0` thiếu) | [`run_01_simulated_wait_5s_single_chrome.json`](run_01_simulated_wait_5s_single_chrome.json) |
| **Run 02** (2 tiến trình Chrome độc lập · chờ 5,5s) | `CHROME_TOPOLOGY=two_independent_processes PR48_SIMULATE_WAIT_MS=5500` | **PASS (`exit=0`)** · `chromeProcessCount=2` (2 PID riêng) · `270/270` mẫu · `webUiMs=6.292/6.302 ms` vs `nodeApi=27/26 ms` · `waitWinA/B`: `CONTINUOUS_VERIFIED` (`6` tick, `maxGapMs=1.006/1.010 ms`, `0` thiếu) | [`run_02_simulated_wait_5s_two_chrome_procs.json`](run_02_simulated_wait_5s_two_chrome_procs.json) |
| **Run 03** (tắt LLM phản hồi nhanh) | `PR45_AI_MODE=llm_off PR48_SIMULATE_WAIT_MS=0` | **PASS (`exit=0`)** · `webUiMs=219/213 ms` vs `nodeApi=22/24 ms` · ghi trung thực `INSUFFICIENT_OBSERVATION_WINDOW` (`0` tick trong 219 ms, không đệm 3,5s sau phản hồi) · khớp toàn bộ 5 thiết bị/tài khoản qua sổ phát độc lập | [`run_03_fast_llm_off_insufficient_window.json`](run_03_fast_llm_off_insufficient_window.json) |
| **Ca âm 1** (đóng băng DOM tới giây cuối) | `PR48_SIMULATE_WAIT_MS=5500 PR48_SIMULATE_DOM_FREEZE=1` | **FAIL đúng kỳ vọng (`exit=1`)** · `FROZEN_OR_DEGRADED` (`1` tick ở giây cuối, `maxGapMs=4.932 / 5.769 ms > 2.800 ms`, thiếu `4` mẫu) | [`neg_01_dom_freeze.json`](neg_01_dom_freeze.json) |
| **Ca âm 2** (sai giờ `19:42 UTC` so với sổ phát) | `PR48_SIMULATE_WAIT_MS=5500 PR48_SIMULATE_WRONG_TIME=1` | **FAIL đúng kỳ vọng (`exit=1`)** · `AI_GRADE_FAIL:PR48_A1:freshnessAccurate:WRONG_TIMESTAMP:2026-12-25T19:42:00Z` | [`neg_02_wrong_time.json`](neg_02_wrong_time.json) |

## 3. Hạn chế còn tồn tại

- Các lượt Run 01–02 dùng CDP `Fetch.enable` mô phỏng độ trễ chờ `5,5s` ở chế độ tắt LLM (`llm_client_chat_invocations_total = 0`); kịch bản kết hợp trực tiếp tải IoT + Chrome + Ollama thật ở quy mô lớn hơn được thực hiện tiếp ở **PR49**.

## 4. Cách quay lui (Rollback)

```powershell
git revert -m 1 <PR48_MERGE_COMMIT>
docker compose -p agrimind_v2_test -f docs/engineering/compose.v2-test.yaml up -d --build agent-core-v2 web-backend-v2
```
