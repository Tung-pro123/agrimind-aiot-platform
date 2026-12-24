# PR39 · Giữ bằng chứng khi mô hình sinh sai hoặc bị cắt (Khắc phục GS07)

- **Nhánh triển khai**: `feat/pr39-grounded-evidence-guard` (tách từ sau PR38 `3fca6f8`)
- **Mục tiêu**: Khắc phục triệt để **GS07** — không chấp nhận câu trả lời LLM chỉ vì đúng JSON; luôn dùng dữ liệu có cấu trúc tính bằng mã làm nguồn chân lý, chặn câu bị cắt dở / mâu thuẫn / nhầm cây / nhầm ngưỡng / nhầm đơn vị / trích dẫn nguồn không tồn tại, giữ tên thiết bị (Q11) và ghi nhận tách biệt giữa mô hình trả lời, trả lời đạt và phương án dự phòng.

## 1. Tệp đã thay đổi / bổ sung

- `Smurf/services/agent-core/api/rag_v2.py`:
  - Bổ sung `_compute_device_verdict(...)` và `evidence.verified_facts` tính bằng mã cho từng thiết bị trong phạm vi hỏi (`LOW` / `HIGH` / `IN_RANGE` / `NO_PROFILE` / `NO_DATA`, kèm `zone_id`, `device_id`, `display_code`, `metrics`, `event_time`, `is_stale`, `soil_range`, `requires_sensor_check`).
  - Bổ sung bộ kiểm chứng hậu sinh `_validate_llm_answer(...)` (không chỉ dựa độ dài chuỗi):
    1. Chặn câu cụt / mất cân bằng ngoặc `()`, `[]`, `{}`, dấu `"`, kết thúc lơ lửng (`TRUNCATED_UNBALANCED_BRACKET`, `TRUNCATED_DANGLING_PUNCTUATION`, `TRUNCATED_DANGLING_CLAUSE`).
    2. Chặn trích dẫn mã nguồn không tồn tại (`NONEXISTENT_CITATION`), đồng thời chuẩn hóa các dạng hợp lệ như `SRC-1`, `[SRC-1]`, `SRC-1 (Tiêu đề)` khi mã gốc thực sự nằm trong `valid_src_ids`.
    3. Chặn nhầm cây (`WRONG_CROP`), nhầm khoảng ngưỡng (`WRONG_THRESHOLD_RANGE`), bịa ngưỡng khi chưa có hồ sơ (`FABRICATED_RANGE_NO_PROFILE`), nhầm đơn vị (`WRONG_UNIT`), thiếu số đo thực (`MISSING_VERIFIED_MOISTURE`), thiếu giờ đo (`MISSING_TIMESTAMP`).
    4. Chặn mâu thuẫn chiều đánh giá (`CONTRADICTORY_VERDICT_EXPECTED_IN_RANGE / LOW / HIGH`), chặn câu dữ liệu cũ bỏ cảnh báo cũ hoặc bỏ khuyến nghị kiểm tra nguồn/cảm biến/mạng (`MISSING_STALE_WARNING` — đã loại trừ tên khu/thiết bị như `"Khu Mẫu Cũ"` trước khi kiểm tra — và `MISSING_STALE_SOURCE_CHECK`), chặn tuyên bố đã tự bật máy bơm (`AUTO_IRRIGATION_CLAIM`).
  - Bổ sung `_ensure_visible_device_names(...)` gắn nhãn nguồn đo xác thực từ `verified_facts` nếu câu LLM hợp lệ quên ghi `display_code` (giải quyết dứt điểm Q11 mà không bịa thêm dữ liệu).
  - Trả các trường ghi nhận tách biệt: `llm_attempted`, `llm_replied`, `llm_validated_ok`, `used_deterministic_fallback`, `fallback_reason`, `validation_failures`.
- `Smurf/services/web-backend/src/modules/v2/v2.controller.ts`:
  - Đồng bộ thông điệp dữ liệu cũ (nêu rõ thời điểm đo + yêu cầu kiểm tra nguồn điện, cảm biến và kết nối mạng trước khi kết luận) và các cờ tách biệt (`llm_attempted`, `llm_replied`, `llm_validated_ok`, `used_deterministic_fallback`) trong `buildLocalGroundedAnswer`.
- `Smurf/services/web-frontend/src/app/components/MultiTenantDashboard.tsx` (đã tích hợp sẵn từ PR38):
  - Hiển thị thẻ `data-testid="ai-verified-evidence"` giữ nguyên số liệu có cấu trúc khi đang chờ/hủy AI và hiển thị cảnh báo `data-testid="ai-sample-drift-note"` khi số liệu thay đổi giữa lượt 1 (`fastOnly: true`) và lượt 2 (`fastOnly: false`).
- Kiểm thử bổ sung:
  - `Smurf/services/agent-core/tests/test_rag_v2_isolation.py` (`test_8_pr39_grounded_validation_and_truncation_guard`).
  - `Smurf/tools/iot-v2-test/test_pr39_ollama_and_guard.mjs`.

## 2. Kết quả kiểm thử trước và sau khi sửa

### Trước khi sửa (sau PR38)
- `docs/testing/iot-v2/review_after_pr37.py`: **4/5 PASS, 1 FAIL** (`test_incomplete_answer_is_not_marked_grounded` — trả nguyên văn `"Dữ liệu độ ẩm tại Khu A2 (Thiết bị"`).

### Sau khi sửa PR39
- `Smurf\services\agent-core\.venv\Scripts\python.exe docs\testing\iot-v2\review_after_pr37.py`: **5/5 OK** (`exit=0`).
- `Smurf\services\agent-core\.venv\Scripts\python.exe -m pytest Smurf\services\agent-core\tests\test_rag_v2_isolation.py -v`: **8/8 PASSED** (gồm đầy đủ ca câu cụt giữa tên thiết bị, kết thúc lơ lửng, nhầm cây, nhầm ngưỡng, ngược chiều cao/thấp, nhầm đơn vị `°C`, trích dẫn nguồn không tồn tại `SRC-999`, thiếu giờ đo, tự nhận bật máy bơm, Q11 giữ tên thiết bị `Độ ẩm 01`, Q17 dữ liệu cũ 1 giờ, khu chưa có hồ sơ cây, thu hồi quyền `403`, giới hạn tần suất `429`).
- Đối chứng Ollama thật `qwen2.5:7b` cho **Q03, Q11, Q17** (`node Smurf/tools/iot-v2-test/test_pr39_ollama_and_guard.mjs`, xem [pr39_live_ollama_q03_q11_q17.json](pr39_live_ollama_q03_q11_q17.json)):
  - **Không còn câu cụt, không sai khu, không lọt Cà chua vào Q03, Q11 có đủ tên thiết bị `Độ ẩm 01`, Q17 có đủ giờ đo + cảnh báo dữ liệu cũ + hướng dẫn kiểm tra nguồn/cảm biến/mạng**.
  - Ghi nhận trung thực tách biệt: `llmAttempted=3`, `llmReplied=2` (Q11 `llm_validated_ok=true` ở 39,8s; Q03 bị bắt `NONEXISTENT_CITATION` do định dạng `"SRC-6 (Cẩm nang...)"` — đã cập nhật chuẩn hóa tiếp sau lượt đo để nhận dạng hợp lệ ở PR40; Q17 quá hạn CPU 90,2s chuyển fallback xác định an toàn), `restoredToDisabledAfterRun=true`.

## 3. Giới hạn & Cách quay lui

- **Giới hạn**: Trên máy chạy CPU-only với RAM trống ~1,8 GiB, suy luận `qwen2.5:7b` tốn ~35–90s/câu và có thể chạm ngưỡng timeout 90s ở ngữ cảnh dài; khi quá hạn hệ thống chủ động rơi về `llm_fallback_deterministic` và không bao giờ tính đó là thành công của LLM.
- **Cách quay lui**: `git revert -m 1 <merge-commit-pr39>` và build lại `agent-core-v2`, `web-backend-v2`.
