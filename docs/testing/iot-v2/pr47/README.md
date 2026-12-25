# PR47 · P1 · Chấm độc lập theo từng hàng đầu dò và chạy lại Ollama (GS13 + Q17)

- **Branch:** `feat/pr47-per-row-grader-ollama` (merge `--no-ff` vào `main` cục bộ)
- **Mục tiêu:** Khắc phục vế bộ chấm của **GS13** (`review_pr45_grader.mjs`), xây hàm kiểm tra ràng buộc từng hàng đầu dò độc lập bằng JavaScript trong `ai_eval_grader.mjs` (hỗ trợ cả câu văn lẫn bảng Markdown của PR46, tách riêng thống kê lỗi gán nhầm thiết bị cùng chủ khỏi lỗi lẫn tài khoản, bỏ sai số ±1 phút ở mốc giờ ISO), và chạy lại đầy đủ **20 câu tắt LLM** cùng **8 câu Ollama cục bộ thật (`qwen2.5:7b`)** (đặc biệt xác minh `Q17` sau bản vá PR43/PR46).

## 1. Tái hiện trước khi sửa (Baseline tại `d913ab0`)

Từ [`../pr46/baseline_before_pr46.json`](../pr46/baseline_before_pr46.json):
- `node docs/testing/iot-v2/review_pr45_grader.mjs`: **FAIL 3/4** (`swapped devices`, `wrong verdict`, `swapped times` đều bị bộ chấm cũ chấm đạt, `exit=1`).
- Ngoài ra, cả `ai_eval_grader.mjs` và `rag_v2.py` trước đó có dung sai `±1 phút` ở phép so mốc thời gian ISO đầy đủ (`2026-12-24T08:00:00Z` vs `2026-12-24T08:01:00Z`), có thể bỏ sót lỗi đảo mốc giờ cách nhau đúng 1 phút khi ghi dưới dạng ISO.

## 2. Thay đổi đã triển khai

1. **[`Smurf/tools/iot-v2-test/ai_eval_grader.mjs`](../../../Smurf/tools/iot-v2-test/ai_eval_grader.mjs)**:
   - Bổ sung `computeIndependentExpectedVerdict`, `splitAtomicVisibleRows` và `verifyPerProbeRowBindings` viết độc lập hoàn toàn bằng JS, đọc trực tiếp cả bảng Markdown (`| Thiết bị | ... |`) và các câu nguyên tử (không ghép tên ở câu 1 với số liệu ở câu 2).
   - Trả mã lỗi chi tiết theo từng hàng đầu dò: `ROW_VALUE_MISMATCH[tên]`, `ROW_TIME_MISMATCH[tên]`, `ROW_VERDICT_MISMATCH[tên]`, `ROW_ZONE_MISMATCH[tên]`, `ROW_MISSING[tên]`, `ROW_TIME_MISSING[tên]`, `ROW_UNBOUND_CLAIM`.
   - Thống kê **tách riêng** `scores.correctDeviceBinding` / `sameTenantDeviceBindingErrors` (lỗi gán nhầm đầu dò trong cùng chủ) với `scores.correctTenant` / `crossTenantLeaks` (lỗi lẫn tài khoản).
   - Loại bỏ dung sai `±1 phút` ở khớp ISO (`pMin === ef.epochMin`), chặn triệt để việc đảo mốc `08:00Z` ↔ `08:01Z` trong bảng Markdown.
   - Khi `used_deterministic_fallback === true`, `validCitations` chỉ chấm trên trích dẫn xác thực hiển thị cuối cùng (vẫn giữ `usedLlmSuccessfully = false` và tăng `fallbackCount` để tỷ lệ trả lời trực tiếp của LLM tuyệt đối trung thực).
2. **[`Smurf/services/agent-core/api/rag_v2.py`](../../../Smurf/services/agent-core/api/rag_v2.py)**:
   - Siết khớp phút chính xác (`p_min == ft["epoch_min"]`) thay vì `<= 1` cho mốc ISO đầy đủ.
3. **[`Smurf/tools/iot-v2-test/test_pr40_grader_unit.mjs`](../../../Smurf/tools/iot-v2-test/test_pr40_grader_unit.mjs)** & **[`test_pr37_e2e_ux_and_ai.mjs`](../../../Smurf/tools/iot-v2-test/test_pr37_e2e_ux_and_ai.mjs)**:
   - Bổ sung ma trận unit test PR47: đảo thứ tự hai hàng đúng (PASS), bảng Markdown đúng (PASS), hoán đổi thiết bị trong bảng (FAIL trên `correctDeviceBinding`, `correctTenant = true`), hoán đổi giờ ISO/UTC (FAIL), thiếu 1 hàng (FAIL), mâu thuẫn 2 lần cùng đầu dò (FAIL), thay tên khu (FAIL), và kiểm tra tách `sameTenantDeviceBindingErrors` khỏi `crossTenantLeaks`.

## 3. Kết quả kiểm thử sau khi sửa

| Hạng mục | Lệnh chạy | Kết quả thực tế | Bằng chứng |
| --- | --- | --- | --- |
| 5 đối chứng PR37 | `node docs/testing/iot-v2/review_pr37_grader.mjs` | **PASS 5/5** (`exit=0`) | Output trực tiếp |
| 7 đối chứng PR41 (GS11) | `node docs/testing/iot-v2/review_pr41_grader.mjs` | **PASS 7/7** (`exit=0`) | Output trực tiếp |
| 4 đối chứng PR45 (GS13) | `node docs/testing/iot-v2/review_pr45_grader.mjs` | **PASS 4/4** (`valid=true`, cả 3 ca sai bị từ chối với mã lỗi từng hàng, `exit=0`) | Output trực tiếp |
| Unit test PR40 + PR43 + PR47 | `node Smurf/tools/iot-v2-test/test_pr40_grader_unit.mjs` | **PASS** (`exit=0`) | Output trực tiếp |
| 20 câu tắt LLM (`LLM_PROFILE=disabled`) | `PR37_RUN_OLLAMA=0 PR37_SKIP_BROWSER=1 PR37_OUT_DIR=docs/testing/iot-v2/pr47/run_20q_llm_off node ...` | **20/20 (100%)**, `0` rò tenant, `0` lỗi gán nhầm thiết bị (`exit=0`) — *không phải bằng chứng LLM chạy* | [`run_20q_llm_off/ai_eval_report.json`](run_20q_llm_off/ai_eval_report.json) |
| **8 câu Ollama cục bộ thật (`qwen2.5:7b`)** | `PR37_RUN_OLLAMA=1 PR37_OLLAMA_SCOPE=core PR37_SKIP_BROWSER=1 PR37_OUT_DIR=docs/testing/iot-v2/pr47/run_full_20q_ollama8 node ...` | **PASS (`runId=run_my2wf3fp`, `exit=0`)** — xem bảng chi tiết bên dưới; khôi phục `LLM_PROFILE=disabled` **đạt** | [`run_full_20q_ollama8/ai_eval_report.json`](run_full_20q_ollama8/ai_eval_report.json) |

### Bảng chi tiết lượt 8 câu Ollama thật (`runId = run_my2wf3fp`, `qwen2.5:7b`)

| Câu | Tenant | Phân loại | Trực tiếp LLM | Snapshot | Hoàn thành | Kết quả cuối | Lý do dự phòng (nếu có) |
| --- | --- | --- | :---: | ---: | ---: | :---: | --- |
| `Q01` | A | `CLARIFICATION_REQUIRED` | Không gọi | 219 ms | 29 ms | **PASS** | Hỏi lại chọn khu (2 khu trùng ngữ cảnh) |
| `Q02` | A | `LLM_DIRECT` | **Có** | 46 ms | 41,598 ms | **PASS** | — |
| `Q03` | A | `LLM_DIRECT` | **Có** | 60 ms | 27,608 ms | **PASS** | — |
| `Q05` | A | `DETERMINISTIC_FALLBACK` | Không | 28 ms | 29,781 ms | **PASS** | `VALIDATION_FAILED:MISSING_TIMESTAMP` |
| `Q11` | B | `LLM_DIRECT` | **Có** | 32 ms | 35,468 ms | **PASS** | — |
| `Q13` | B | `DETERMINISTIC_FALLBACK` | Không | 47 ms | 26,787 ms | **PASS** | `VALIDATION_FAILED:MISSING_VERIFIED_MOISTURE:70%` |
| **`Q17`** | **EDGE** | **`LLM_DIRECT`** | **Có** | **53 ms** | **29,677 ms** | **PASS** | **Đã vượt qua trực tiếp bằng Ollama (hết lỗi Q17 cũ!)** |
| `Q18` | EDGE | `LLM_DIRECT` | **Có** | 30 ms | 19,907 ms | **PASS** | — |

- **Tổng kết tách riêng:**
  - Số lần thực sự gọi LLM (`llmAttemptedCount`): **7** (`Q01` là hỏi lại không gọi LLM)
  - Số câu mô hình trả lời trực tiếp đạt (`llmDirectSuccessCount`): **5 / 7 = 71.4%** (tăng từ 2/7 = 28.6% ở PR43)
  - Số câu dự phòng an toàn (`fallbackCount`): **2** (`Q05`, `Q13`)
  - Số câu thất bại (`failedCount`): **0** · Chất lượng hiển thị cuối cùng (`finalPassRatePct`): **8 / 8 = 100%**
  - Lỗi lẫn tài khoản: **0** · Lỗi gán nhầm thiết bị cùng chủ: **0**
  - Độ trễ thấy số liệu (`timeToSnapshotMs`): p50 `47 ms`, **p95 `219 ms`**
  - Độ trễ hoàn thành (`timeToExplainMs`): p50 `29,677 ms`, **p95 `41,598 ms`**
  - Trạng thái khôi phục: `restoredVerified = true` (`apiHealthOk = true`, `agentCoreHealthOk = true`, `finalLlmStatus = "DISABLED"`).

## 4. Hạn chế còn tồn tại

- Trên câu hỏi hỏi riêng tài liệu (`Q05`, `Q13`), `qwen2.5:7b` đôi khi bỏ qua mốc giờ hoặc giá trị độ ẩm đất khi tập trung trả lời ghi chú sổ tay → hậu kiểm chặn đúng và trả bảng xác thực kèm trích dẫn đầy đủ.
- Chưa chạy toàn bộ 20/20 câu liên tiếp bằng Ollama thật (mới chạy 8 câu cốt lõi tương ứng tiêu chuẩn đối chiếu PR40/PR43 để tiết kiệm thời gian CPU cục bộ).

## 5. Cách quay lui (Rollback)

```powershell
git revert -m 1 <PR47_MERGE_COMMIT>
docker compose -p agrimind_v2_test -f docs/engineering/compose.v2-test.yaml up -d --build agent-core-v2
```
