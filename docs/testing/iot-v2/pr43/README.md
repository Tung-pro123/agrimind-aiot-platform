# PR43 · P1 · Chấm đúng nội dung người dùng nhìn thấy (GS11)

- **Branch:** `feat/pr43-strict-visible-grader` (merge `--no-ff` vào `main` cục bộ)
- **Mục tiêu:** Khắc phục triệt để **GS11** trong [`ra-soat-sau-pr41.md`](../ra-soat-sau-pr41.md): tách dữ liệu kỳ vọng độc lập khỏi output mô hình; đối chiếu chính xác loại đại lượng, dấu âm vs dấu nối khoảng, đơn vị, thứ tự ngưỡng dưới–trên, cực tính kết luận không bị phủ định, và giờ đo gắn đúng mẫu (hỗ trợ giờ địa phương UTC+7 tương đương và qua nửa đêm, phát hiện hai mốc giờ mâu thuẫn); không chấm đạt nếu từ khóa chỉ nằm trong tên khu, tiêu đề hoặc trích dẫn; báo cáo tách biệt độ đúng câu trả lời cuối cùng với tỷ lệ mô hình trả lời trực tiếp đạt trên số lần thực sự gọi.

## 1. Tái hiện trước khi sửa (Baseline tại `ee10737`)

Từ [`../pr42/baseline_before_pr42.json`](../pr42/baseline_before_pr42.json):
- `node docs/testing/iot-v2/review_pr41_grader.mjs`: **FAIL 6/7** (`valid` pass; cả 6 biến thể sai `wrong hour`, `conflicting times`, `wrong metric`, `negated verdict`, `reversed range`, `negative moisture` đều bị bộ chấm cũ cho qua — `exit=1`).
- Nguyên nhân gốc:
  1. `matchSingleTokenStrict` dùng `includes` không có ranh giới từ Unicode nên `"khô"` khớp nhầm chuỗi con bên trong `"không"` (bỏ sót phủ định `"không thấp hơn"`).
  2. Chưa phân biệt dấu âm đơn nguyên (`-30%`) với dấu nối khoảng (`20-30%`), chưa kiểm tra thứ tự `min <= max` cho ngưỡng (`65–45%`), chưa ràng buộc loại đại lượng (`độ ẩm đất` vs `độ ẩm không khí`), chưa kiểm tra hai mốc thời gian mâu thuẫn khi dòng tiêu đề đúng nhưng thân câu ghi giờ sai.
  3. `test_pr37_e2e_ux_and_ai.mjs` chưa truyền `expectedDevices` độc lập từ dữ liệu đo harness tự phát mà lấy lại từ `b.evidence.devices` do dịch vụ trả về.

## 2. Thay đổi đã triển khai

1. **[`Smurf/tools/iot-v2-test/ai_eval_grader.mjs`](../../../Smurf/tools/iot-v2-test/ai_eval_grader.mjs)**:
   - Ưu tiên `opts.expectedDevices` / `qDef.expectedDevices` độc lập với kết quả mô hình (chỉ rơi về `b.evidence.devices` khi caller cũ không truyền).
   - Dùng ranh giới từ Unicode `(?<![\p{L}\p{N}_])...(?![\p{L}\p{N}_])` để loại hoàn toàn lỗi `"khô"` khớp nhầm vào `"không"`.
   - Thêm `hasUnaryNegativeNumeric(...)` (từ chối `-30%`, chấp nhận dấu nối khoảng `20-30%`), kiểm tra `lo <= hi` và đối chiếu khoảng ngưỡng kỳ vọng (chặn `65–45%`).
   - Thêm ràng buộc loại đại lượng (`độ ẩm đất` vs `độ ẩm không khí`, `nhiệt độ đất` vs `nhiệt độ không khí`).
   - Nâng cấp `hasVisibleTimestampAndMatchingDate(...)`: đối chiếu trực tiếp với `expectedDevices[].event_time` ở UTC và UTC+7 tương đương (gồm đổi ngày qua nửa đêm), chặn giờ sai (`19:42 UTC`), ngày sai, thiếu giờ, và hai mốc giờ mâu thuẫn (`08:00Z` + `19:42 UTC`).
   - Thêm `stripNonClaimContexts(...)`: loại phần đầu `[Nguồn đo xác thực: ...]`, khối trích dẫn `Tài liệu tham chiếu thuộc phạm vi của bạn:\n• ...`, tiêu đề Markdown/dòng `Tiêu đề:`, blockquote, chuỗi trong dấu ngoặc kép/«» và tên khu/thiết bị/trại khi chấm cực tính kết luận và nhận định dữ liệu cũ — bảo đảm không chấm đạt khi từ khóa chỉ nằm trong tên khu, tiêu đề hay trích dẫn.
   - Tách rõ các chỉ số đầu ra trong `evaluateEvalRun`: `llmAttemptedCount`, `llmDirectSuccessCount`, `llmDirectRateOfAttemptedPct`, `fallbackCount`, `clarificationCount`, `failedCount`, `strictAnswerPassCount`, `finalPassRatePct`.
2. **[`Smurf/tools/iot-v2-test/test_pr37_e2e_ux_and_ai.mjs`](../../../Smurf/tools/iot-v2-test/test_pr37_e2e_ux_and_ai.mjs)**:
   - `sendConsecutiveSamples(...)` trả về `{ eventIds, lastMeasuredAt }` để xây `expectedDevices` độc lập cho toàn bộ 20 câu hỏi.
   - Tách rõ bản tóm tắt `llmOff` (ghi rõ không phải bằng chứng mô hình chạy) và `liveOllama` (số lần thực gọi, số câu trực tiếp đạt, tỷ lệ đạt trên số lần gọi, dự phòng, hỏi lại, thất bại, độ đúng cuối cùng).
3. **[`Smurf/tools/iot-v2-test/test_pr40_grader_unit.mjs`](../../../Smurf/tools/iot-v2-test/test_pr40_grader_unit.mjs)**:
   - Mở rộng thêm 6 nhóm unit test PR43: `expectedDevices` độc lập bắt `event_time` giả mạo, giờ UTC+7 tương đương & đổi ngày qua nửa đêm, dấu âm `-30%` vs dấu nối khoảng `20-30%` & đảo ngưỡng `65–45%`, từ khóa chỉ nằm trong tên khu/tiêu đề/trích dẫn/khối `[SRC-1]`, sai loại đại lượng, và tách tỷ lệ `llmDirectRateOfAttemptedPct`.
4. **[`Smurf/services/agent-core/api/rag_v2.py`](../../../Smurf/services/agent-core/api/rag_v2.py) & [`test_rag_v2_isolation.py`](../../../Smurf/services/agent-core/tests/test_rag_v2_isolation.py)** (lỗi thực phát hiện khi chạy 8 câu Ollama thật):
   - Khi chạy 8 câu Ollama thật (`run_full_20q_ollama8`), bộ chấm PR43 bắt được lỗi thật trên `Q17`: Ollama nhét chuỗi chứa ngoặc mở chưa đóng `[DỮ LIỆU CŨ ...` vào `cited_sources`, và dòng ghi chú dự phòng cũ chép nguyên văn `validation_failures` vào `answer_vi` khiến câu trả lời cuối có ngoặc lệch (`TRUNCATED_UNBALANCED_BRACKET`). Đã sửa dòng ghi chú dự phòng chỉ hiển thị mã lỗi ngắn (`f.split(":", 1)[0]`, ví dụ `NONEXISTENT_CITATION`), không rò nguyên văn chuỗi lỗi từ LLM ra `answer_vi`, và bổ sung unit test xác minh.

## 3. Kết quả kiểm thử sau khi sửa

| Hạng mục | Lệnh chạy | Kết quả thực tế | Bằng chứng |
| --- | --- | --- | --- |
| 5 đối chứng PR37 | `node docs/testing/iot-v2/review_pr37_grader.mjs` | **PASS 5/5** (`exit=0`) | Output trực tiếp |
| 7 đối chứng PR41 (GS11) | `node docs/testing/iot-v2/review_pr41_grader.mjs` | **PASS 7/7** (`valid=true`, cả 6 câu sai `false`, `exit=0`) | Output trực tiếp |
| Unit test PR40 + PR43 | `node Smurf/tools/iot-v2-test/test_pr40_grader_unit.mjs` | **PASS** (`exit=0`) | Output trực tiếp |
| Kiểm thử âm 1 (sai khu Q02) | `PR40_SIMULATE_WRONG_ZONE=1 PR37_RUN_OLLAMA=0 PR37_SKIP_BROWSER=1 node ...` | **FAIL đúng kỳ vọng** (`exit=1`, lý do `Q02(correctZone:MISMATCH)`) | [`neg_wrong_zone/ai_eval_report.json`](neg_wrong_zone/ai_eval_report.json) |
| Kiểm thử âm 2 (lỗi khôi phục) | `PR40_SIMULATE_RESTORE_FAIL=1 PR37_RUN_OLLAMA=0 PR37_SKIP_BROWSER=1 node ...` | **FAIL đúng kỳ vọng** (`exit=1`, lý do `RESTORATION_FAILED:SIMULATED_RESTORE_FAILURE`) | [`neg_restore_fail/ai_eval_report.json`](neg_restore_fail/ai_eval_report.json) |
| 20 câu tắt LLM (`LLM_PROFILE=disabled`) | `PR37_RUN_OLLAMA=0 PR37_SKIP_BROWSER=1 PR37_OUT_DIR=docs/testing/iot-v2/pr43/run_20q_llm_off node ...` | **20/20 (100%)**, `0` rò tenant (`exit=0`) — **không tính là bằng chứng LLM chạy** | [`run_20q_llm_off/ai_eval_report.json`](run_20q_llm_off/ai_eval_report.json) |
| 8 câu Ollama thật (`qwen2.5:7b` cục bộ) | `PR37_RUN_OLLAMA=1 PR37_OLLAMA_SCOPE=core PR37_SKIP_BROWSER=1 PR37_OUT_DIR=docs/testing/iot-v2/pr43/run_full_20q_ollama8 node ...` | Xem bảng tách riêng bên dưới (`exit=1` vì phát hiện lỗi Q17 thật; khôi phục `LLM_PROFILE=disabled` **đạt**) | [`run_full_20q_ollama8/ai_eval_report.json`](run_full_20q_ollama8/ai_eval_report.json) |

### Bảng số liệu tách riêng lượt 8 câu Ollama cục bộ (`qwen2.5:7b`)

| Chỉ số | Giá trị đo thực tế | Ghi chú từng câu |
| --- | ---: | --- |
| Tổng số câu chạy | **8** | `Q01, Q02, Q03, Q05, Q11, Q13, Q17, Q18` |
| Số câu hỏi lại (không gọi LLM) | **1** | `Q01` (`clarification_required`, 29 ms) |
| Số lần thực sự gọi mô hình (`llmAttemptedCount`) | **7** | `Q02, Q03, Q05, Q11, Q13, Q17, Q18` |
| Số câu mô hình trả lời trực tiếp đạt (`llmDirectSuccessCount`) | **2** | `Q02` (34,291 ms), `Q05` (32,217 ms) |
| **Tỷ lệ mô hình trả lời đạt / số lần gọi (`llmDirectRateOfAttemptedPct`)** | **28.6% (2/7)** | Đã tách hoàn toàn khỏi fallback và lượt tắt LLM |
| Số câu dự phòng (`fallbackCount`) | **5** | `Q03` (timeout 90,145 ms), `Q11` (`MISSING_TIMESTAMP` 30,309 ms), `Q13` (`MISSING_TIMESTAMP` 25,203 ms), `Q17` (`NONEXISTENT_CITATION` 60,650 ms), `Q18` (timeout 90,216 ms) |
| Số câu thất bại (`failedCount`) | **1** | `Q17` bị bộ chấm PR43 bắt lỗi rò ngoặc `[` từ `cited_sources` vào chân câu dự phòng (đã vá ở `rag_v2.py` ngay sau đó + kiểm thử unit) |
| **Độ đúng câu trả lời cuối cùng (`finalPassRatePct`)** | **87.5% (7/8)** | `0` rò dữ liệu chéo tenant |
| Thời gian thấy số liệu (`timeToSnapshotMs`) | min 34 ms · p50 58 ms · **p95 200 ms** | Đường nhanh độc lập với thời gian chờ LLM |
| Thời gian hoàn thành (`timeToExplainMs`) | min 29 ms · p50 34,291 ms · **p95 90,216 ms** | Laptop CPU cục bộ (`i7-13620H`, 15.71 GiB RAM) |
| Trạng thái khôi phục (`restorationStatus`) | **`restoredVerified = true`** | `apiHealthOk=true`, `agentCoreHealthOk=true`, `finalLlmStatus="DISABLED"`, tiến trình Ollama tạm đã tắt để giải phóng RAM |

## 4. Hạn chế còn tồn tại & ghi nhận trung thực

1. Trên máy laptop CPU cục bộ không GPU rời chuyên dụng, `qwen2.5:7b` có tỷ lệ trả lời trực tiếp đạt mới là **2/7 (28.6%)** do 2 câu chạm ngưỡng timeout 90 giây (`Q03`, `Q18`), 2 câu quên kèm giờ đo (`Q11`, `Q13` → hệ thống chặn đúng và trả fallback có giờ đo xác thực), và 1 câu (`Q17`) nhét chuỗi văn bản vào `cited_sources`.
2. Lượt 20 câu tắt LLM đạt `20/20` chỉ xác nhận lớp tổng hợp xác thực hoạt động đúng — **không** phải bằng chứng chất lượng sinh văn bản của LLM.
3. Sau khi vá lỗi chân câu dự phòng `rag_v2.py` (không chép nguyên văn chuỗi lỗi từ LLM vào `answer_vi`), bộ test Python (`review_after_pr37.py`, `review_after_pr41.py`, `pytest test_rag_v2_isolation.py`) đã xác minh đạt; bản chạy 8 câu Ollama trước đó (`run_full_20q_ollama8`) được giữ nguyên làm bằng chứng trung thực không chỉnh sửa.

## 5. Cách quay lui (Rollback)

```powershell
git revert -m 1 <PR43_MERGE_COMMIT>
docker compose -p agrimind_v2_test -f docs/engineering/compose.v2-test.yaml up -d --build agent-core-v2
```
