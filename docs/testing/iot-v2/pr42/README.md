# PR42 · Giữ câu trả lời đúng với mẫu đo (Khắc phục GS10)

- **Nhánh triển khai**: `feat/pr42-sample-bound-grounding` (tách từ mốc `ee10737`)
- **Mục tiêu**: Khắc phục triệt để **GS10** — ràng buộc từng nhận định của mô hình với đúng bộ dữ liệu mẫu có cấu trúc (`zone_id`, thiết bị, `event_time`, đại lượng, giá trị, đơn vị, ngưỡng, `profile_version`, độ mới); chặn tuyệt đối sai giờ, sai loại độ ẩm (đất vs không khí), ngược cực tính kết luận (`thấp hơn khoảng 20–40%`), đổi dấu âm, đảo ngưỡng và không để tiêu đề nguồn xác thực che câu sai bên dưới.

## 1. Tệp đã thay đổi / bổ sung

- `Smurf/services/agent-core/api/rag_v2.py`:
  - Mở rộng `evidence.verified_facts` kèm `farm_id`, `timezone`, `stage`, `profile_version`, `freshness_status` (`FRESH` / `STALE` / `NO_DATA`) và danh sách `measurements` tính từng đại lượng bằng mã (`soil_moisture_pct`, `air_humidity_pct`, `air_temperature_c`, ...).
  - Bổ sung `_validate_timestamps_against_facts(...)` xác thực giờ đo theo đúng mẫu (hỗ trợ tương đương `UTC` ↔ `UTC+7` / `Asia/Ho_Chi_Minh` kể cả qua mốc nửa đêm `19:00Z ↔ 02:00 UTC+7 ngày hôm sau`, chặn sai giờ `19:42 UTC`, sai ngày, thiếu giờ và hai mốc thời gian mâu thuẫn trên cùng mẫu).
  - Bổ sung kiểm tra ràng buộc loại đại lượng (chặn đổi `độ ẩm đất` ↔ `độ ẩm không khí` và `nhiệt độ đất` ↔ `nhiệt độ không khí`, kể cả khi hai cảm biến cùng mang giá trị `30%`).
  - Thay danh sách cụm từ tĩnh bằng biểu thức chính quy cực tính có nhận diện phủ định (`_LOW_CLAIM_RE`, `_HIGH_CLAIM_RE`, `_IN_RANGE_CLAIM_RE`), chặn `"thấp hơn khoảng 20–40%"`, phủ định kết luận (`"không nằm trong khoảng"`), đảo ngưỡng (`40–20%`) và giá trị âm (`-30%`).
  - Thực thi kiểm chứng trên văn bản LLM thô **trước** khi gắn bất kỳ tiêu đề nguồn nào (`_ensure_visible_device_names`), đảm bảo câu sai không bao giờ bị che dưới tiêu đề đúng.
  - Trả trường trạng thái tách biệt: `response_category` (`LLM_DIRECT` / `DETERMINISTIC_FALLBACK` / `DETERMINISTIC_LLM_OFF` / `CLARIFICATION_REQUIRED`), `has_stale_data`, `explanation_sample_times`.
- `Smurf/services/web-backend/src/modules/v2/v2.controller.ts`:
  - Trả thêm `f.timezone` trong truy vấn RLS `latest` gửi sang Agent Core.
- `Smurf/services/web-frontend/src/app/components/MultiTenantDashboard.tsx`:
  - Hiển thị rõ `data-testid="ai-explanation-sample-time"` (mẫu thời điểm mà lời giải thích áp dụng) và ghi nhận `Dashboard mới nhất` khi luồng 1 Hz tiến tiếp trong lúc chờ giải thích, không đóng băng dashboard.
- Kiểm thử bổ sung:
  - `Smurf/services/agent-core/tests/test_rag_v2_isolation.py` (`test_9_pr42_sample_bound_grounding_edge_matrix`).
  - `Smurf/tools/iot-v2-test/test_pr42_live_drift_and_zone_switch.mjs`.

## 2. Kết quả kiểm thử trước và sau khi sửa

### Trước khi sửa (mốc `ee10737` — xem [baseline_before_pr42.json](baseline_before_pr42.json))
- `review_after_pr41.py`: **FAIL 3/4 ca mâu thuẫn** (`wrong time`: `19:42 UTC`, `wrong metric`: `Độ ẩm không khí`, `wrong verdict`: `thấp hơn khoảng 20–40%` đều lọt với `mode=llm_generated_grounded`).

### Sau khi sửa PR42
- `Smurf\services\agent-core\.venv\Scripts\python.exe -B -X utf8 docs/testing/iot-v2/review_after_pr37.py`: **5/5 OK**.
- `Smurf\services\agent-core\.venv\Scripts\python.exe -B -X utf8 docs/testing/iot-v2/review_after_pr41.py`: **ALL OK** (`test_correct` PASS, 4/4 `test_contradictions` bị chặn sạch không hiển thị nguyên văn).
- `pytest Smurf/services/agent-core/tests/test_rag_v2_isolation.py -v`: **9/9 PASSED** (gồm đất & không khí cùng `30%`, 2 mẫu liên tiếp `08:00→08:01`, `UTC ↔ UTC+7`, qua nửa đêm `19:00Z ↔ 02:00 UTC+7 ngày 25/12`, sai ngày, mâu thuẫn giờ, đảo ngưỡng, số âm, phủ định kết luận, dữ liệu cũ, thiếu hồ sơ).
- `npx tsc --noEmit --incremental false` ở `web-backend` và `web-frontend`: **exit 0**.
- Chrome trực tiếp (`node Smurf/tools/iot-v2-test/test_pr42_live_drift_and_zone_switch.mjs`, xem [pr42_live_drift_evidence.json](pr42_live_drift_evidence.json)): **PASS**:
  - Luồng 1 Hz tiếp tục cập nhật dashboard (`seq 5 → 8`) trong lúc chờ lời giải thích; thẻ AI hiện rõ `Mẫu lời giải thích: Độ ẩm A2 @ 20:45:02` và cảnh báo mẫu mới hơn.
  - Đổi khu `Khu A → Khu A2` khi đang chờ hủy sạch lượt cũ (`Đã hủy lượt hỏi AI`), không rò rỉ câu cũ và 0 rò rỉ bí mật — ảnh chụp tại [pr42_zone_switch_mid_wait_redacted.png](pr42_zone_switch_mid_wait_redacted.png).
  - Đổi tài khoản A → B không để lại dữ liệu tài khoản cũ.

## 3. Giới hạn & Cách quay lui

- **Giới hạn**: Chưa đo thống kê tỷ lệ tự sinh câu mâu thuẫn trên tập lớn các mô hình LLM khác nhau; kiểm thử mô hình thật `qwen2.5:7b` sẽ được chạy lại cùng bộ chấm mới ở PR43.
- **Cách quay lui**: `git revert -m 1 <merge-commit-pr42>` và build lại `agent-core-v2`, `web-backend-v2`, `web-frontend-v2`.
