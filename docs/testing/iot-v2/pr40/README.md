# PR40 · Chấm đúng câu trả lời AI & trả đúng mã thoát nghiêm ngặt (Khắc phục GS08)

- **Nhánh triển khai**: `feat/pr40-strict-ai-grader` (tách từ sau PR39 `24c6f75`)
- **Mục tiêu**: Khắc phục triệt để **GS08** — tách hàm chấm thuần để trình chạy và bài đối chứng Node import cùng một hàm, chấm khớp chính xác số/đơn vị/ranh giới tên khu/giờ hiển thị/ngày/mâu thuẫn kết luận trên toàn văn, tách biệt đúng tài khoản vs đúng khu vs có tên thiết bị, không tính fallback là thành công của Ollama, và trả mã thoát khác 0 khi bất kỳ điều kiện bắt buộc hoặc bước khôi phục nào thất bại.

## 1. Tệp đã thay đổi / bổ sung

- `Smurf/tools/iot-v2-test/ai_eval_grader.mjs` (mới):
  - Export hàm thuần `gradeQuestion`, `evaluateEvalRun`, `hasBoundaryZoneMatch`, `hasExactNumericToken`, `matchExpectedMetrics`, `checkVerdictAndSyntax`, `hasVisibleTimestampAndMatchingDate`, `PR37_Q02_FIXTURE`.
  - Khớp số và đơn vị có ranh giới: `30%`, `30.0%`, `30,0%` hợp lệ; `130%` và `30°C` đều bị từ chối khi yêu cầu `30%`.
  - Khớp tên khu có ranh giới Unicode + gạch nối: `Khu A` không khớp `Khu A2` hay `Khu A-2`.
  - Kiểm tra giờ đo hiển thị trực tiếp trong `answer_vi` (hoặc thẻ bằng chứng UI chỉ khi `uiEvidenceCardVerified: true`), **không dùng `evidence.devices[0].event_time` trong metadata để cho câu văn thiếu giờ đạt**; kiểm tra khớp ngày nếu câu trả lời có nêu ngày.
  - Chặn câu có đúng từ khóa nhưng kết luận ngược chiều (ví dụ `"cao hơn 45–65%, không phải thấp"`) và chặn câu cắt dở mất cân bằng ngoặc.
  - Chấm trên **toàn văn `answer_vi`** trước khi rút gọn `answerPreview` (900 ký tự).
  - Tách độc lập các chiều điểm: `correctTenant`, `correctZone`, `hasDeviceName`, `correctMetrics`, `groundedExplanation`, `freshnessAccurate`, `validCitations`, `usedLlmSuccessfully`.
  - Hàm `evaluateEvalRun` tách `runStatus`, `answerQuality`, `restorationStatus`, `exitCode` và buộc `exitCode = 1` nếu bất kỳ ca bắt buộc, độ cách ly, độ phủ Ollama (khi yêu cầu), hoặc xác minh khôi phục nào thất bại.
- `docs/testing/iot-v2/review_pr37_grader.mjs`:
  - Đổi bộ chuyển đổi cắt chuỗi `vm.runInNewContext` sang `import { gradeQuestion, PR37_Q02_FIXTURE } from "../../../Smurf/tools/iot-v2-test/ai_eval_grader.mjs"`, giữ nguyên 5 đầu vào và 5 nhãn mong đợi.
- `Smurf/tools/iot-v2-test/test_pr37_e2e_ux_and_ai.mjs`:
  - Import trực tiếp `gradeQuestion` và `evaluateEvalRun` từ `ai_eval_grader.mjs`.
  - Hỗ trợ `PR37_OUT_DIR` / `RUN_ID` để lưu từng lượt chạy vào thư mục riêng (không ghi đè báo cáo cũ ở `docs/testing/iot-v2/pr37/`).
  - Đo tách biệt `timeToSnapshotMs` (lượt 1 lấy số liệu) và `timeToExplainMs` (lượt 2 hoàn tất giải thích).
  - Chụp cấu hình LLM ban đầu, đợi sức khỏe cả `/api/v2/health` và Agent Core `/health` có giới hạn thời gian sau khi khôi phục, và trả `process.exit(evalOutcome.exitCode)`.
- `Smurf/services/agent-core/api/rag_v2.py` & `Smurf/services/web-backend/src/modules/v2/zone-scope.util.ts`:
  - Bổ sung `_safe_snippet(...)` cắt đoạn tài liệu RAG sạch theo ranh giới từ/ngoặc (không cắt giữa ngoặc đơn gây mất cân bằng cú pháp ở chế độ LLM tắt — phát hiện bởi chính bộ chấm PR40!).
  - Chuẩn hóa phản hồi `UNKNOWN_ZONE` không lặp lại tên khu ngoại lai trong câu trả lời.
- `Smurf/tools/iot-v2-test/test_pr40_grader_unit.mjs` (mới): bộ kiểm thử đơn vị toàn diện cho hàm chấm và chính sách mã thoát.

## 2. Kết quả kiểm thử trước và sau khi sửa

### Trước khi sửa (mốc `8f8e160` — xem `docs/testing/iot-v2/pr38/baseline_before_pr38.json`)
- `node docs/testing/iot-v2/review_pr37_grader.mjs`: **2/5 PASS, 3 FAIL** (`wrong zone`, `wrong number`, `missing time in answer`).

### Sau khi sửa PR40
1. `node docs/testing/iot-v2/review_pr37_grader.mjs`: **5/5 PASS** (`exit=0`).
2. `node Smurf/tools/iot-v2-test/test_pr40_grader_unit.mjs`: **PASS** (`exit=0`) — kiểm chứng `30%` vs `130%`, `30,0%` vs `30.0%`, `30°C`, `Khu A` vs `Khu A2/A-2`, thiếu giờ, sai ngày, thẻ UI xác thực/chưa xác thực, kết luận ngược, rò rỉ sau ký tự thứ 900, tách `hasDeviceName` khỏi `correctTenant`, không tính fallback là thành công Ollama, và mã thoát `1`.
3. **Thử nghiệm âm có chủ đích trên CLI (`test_pr37_e2e_ux_and_ai.mjs`)**:
   - Trả lời sai khu (`PR40_SIMULATE_WRONG_ZONE=1`, xem [neg_wrong_zone/ai_eval_report.json](neg_wrong_zone/ai_eval_report.json)): **`exitCode = 1`** (`LLM_OFF_FAILED:Q02(correctZone)`).
   - Khôi phục thất bại (`PR40_SIMULATE_RESTORE_FAIL=1`, xem [neg_restore_fail/ai_eval_report.json](neg_restore_fail/ai_eval_report.json)): **`exitCode = 1`** (`RESTORATION_FAILED:SIMULATED_RESTORE_FAILURE`).
4. **Chạy đủ 20 câu LLM tắt + 8 câu cốt lõi Ollama thật `qwen2.5:7b` + Walkthrough Chrome** (xem [run_full_20q_ollama8/ai_eval_report.json](run_full_20q_ollama8/ai_eval_report.json)):
   - `runStatus`: **`PASS`**, `exitCode = 0`, **`0` rò rỉ chéo tài khoản**.
   - **20 câu LLM tắt (`LLM_PROFILE=disabled`)**: **`20/20`** đạt mọi chiều chấm nghiêm ngặt.
   - **8 câu cốt lõi Ollama thật (`qwen2.5:7b`)**:
     - Chất lượng câu trả lời cuối cùng (chấm chặt): **`8/8`** (`Q01`, `Q02`, `Q03`, `Q05`, `Q11`, `Q13`, `Q17`, `Q18` đều đạt, không câu cụt, không sai khu).
     - **Ghi nhận trung thực tách biệt LLM vs dự phòng**: `llmValidatedSuccess = 3/8` (`Q02` 49,4s, `Q05` 36,8s, `Q17` 33,9s sinh trực tiếp bởi `qwen2.5:7b` và qua hậu kiểm); `Q01` trả làm rõ ngay (`26 ms`, không gọi LLM); `4` câu dùng `llm_fallback_deterministic` (`Q13` bị hậu kiểm chặn ở `29,8s`; `Q03`, `Q11`, `Q18` quá hạn 90s trên CPU-only và tự rơi về dữ liệu xác định). Không câu fallback nào được tính là thành công của Ollama.
     - Thời gian thấy số liệu (`timeToSnapshotMs`): min `32 ms`, **p50 `158 ms`**, p95 `233 ms` vs thời gian hoàn tất giải thích (`timeToExplainMs`): min `26 ms`, p50 `49.408 ms`, p95 `92.342 ms`.
   - **Trạng thái hoàn nguyên (`restorationStatus`)**: `restoredVerified = true`, `apiHealthOk = true`, `agentCoreHealthOk = true`, `finalLlmStatus = "DISABLED"`.

## 3. Giới hạn & Cách quay lui

- **Giới hạn**: Chưa chạy mở rộng toàn bộ 20/20 câu liên tiếp với Ollama thật trên laptop CPU-only RAM thấp (~1,8 GiB trống khi chạy kèm Docker) do mỗi câu tốn ~35–90s (~15–25 phút liên tục và dễ chạm timeout CPU 90s); đã chạy đủ 20/20 câu LLM tắt và 8/8 câu cốt lõi với Ollama thật.
- **Cách quay lui**: `git revert -m 1 <merge-commit-pr40>` và build lại `agent-core-v2` nếu cần.
