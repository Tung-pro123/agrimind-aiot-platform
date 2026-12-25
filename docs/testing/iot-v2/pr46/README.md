# PR46 · P0 · Trả lời đúng từng đầu dò (GS13)

- **Branch:** `feat/pr46-per-probe-binding` (merge `--no-ff` vào `main` cục bộ)
- **Mục tiêu:** Khắc phục triệt để **GS13** trong [`ra-soat-sau-pr45.md`](../ra-soat-sau-pr45.md): khi có nhiều đầu dò trong cùng một khu trồng (ví dụ `Đầu dò 01` 30% lúc `08:00 UTC` và `Đầu dò 02` 50% lúc `08:01 UTC` cùng tại `Khu A2`, Nha đam `20–40%`), mỗi nhận định phải được ràng buộc nguyên tử theo đúng từng thiết bị, thời điểm/`event_id`, đại lượng, đơn vị và kết luận tính từ hồ sơ cây — không ghép tên ở câu thứ nhất với số liệu ở câu thứ hai, dựng bảng số liệu xác thực bằng mã, phân biệt thiết bị trùng tên mà không lộ UUID hay ID nội bộ lên giao diện.

## 1. Tái hiện trước khi sửa (Baseline tại `d913ab0`)

Từ [`baseline_before_pr46.json`](baseline_before_pr46.json):
- `review_after_pr45.py`: **FAIL 3/4** (`valid` pass; cả 3 câu sai `swapped devices`, `wrong verdict`, `swapped times` đều vẫn mang nhãn `llm_generated_grounded`, `exit=1`).
- `review_pr45_grader.mjs`: **FAIL 3/4** (`exit=1`, xử lý tiếp ở PR47).
- Nguyên nhân gốc: `_validate_llm_answer` trong `rag_v2.py` chỉ kiểm tra cực tính kết luận khi `len(verified_facts) == 1` và kiểm tra giá trị/thời điểm trên toàn chuỗi thay vì ràng buộc nguyên tử theo từng hàng đầu dò.

## 2. Thay đổi đã triển khai

1. **[`Smurf/services/agent-core/api/rag_v2.py`](../../../Smurf/services/agent-core/api/rag_v2.py)**:
   - Nâng cấp `_build_device_evidence(...)`:
     - Gắn `event_id`, `display_label`, `is_duplicate_display_code`, `measurements` và `verdict` tính bằng mã cho từng mẫu.
     - Tự động phân biệt thiết bị trùng `display_code` bằng nhãn an toàn không chứa UUID/ID nội bộ: cùng khu → `Tên (cảm biến #1)`, `Tên (cảm biến #2)`; khác khu/nông trại → `Tên (Khu · Nông trại)`.
     - Dựng sẵn **bảng Markdown xác thực bằng mã** (`| Thiết bị | Khu · Nông trại | Thời điểm đo | Số đo | Đánh giá theo hồ sơ cây |`) cho cả luồng tắt LLM lẫn dự phòng khi chặn câu sai.
   - Bổ sung `_split_atomic_probe_segments(...)`, `_select_required_probes(...)`, `_match_probes_in_segment(...)`, và `_validate_probe_row_binding(...)`:
     - Tách câu trả lời theo từng hàng bảng / từng câu nguyên tử (không ghép tên ở câu 1 với số liệu ở câu 2, tách đúng cả câu kết thúc bằng chữ số như `"Khu A2. ..."`).
     - Kiểm tra riêng từng đầu dò: giá trị `%` / `°C`, thời điểm đo khớp đúng mẫu của chính đầu dò đó, khoảng ngưỡng & trạng thái `NO_PROFILE`, cực tính kết luận `LOW`/`HIGH`/`IN_RANGE` trên mọi hàng, trạng thái cũ/mới `is_stale` riêng từng đầu dò, thiếu hàng (`MISSING_PROBE_ROW`), mâu thuẫn hai lần và tên trùng thiếu nhãn phân biệt (`AMBIGUOUS_DUPLICATE_DEVICE_NAME`).
   - Cập nhật system prompt yêu cầu mô hình viết mỗi thiết bị thành một câu/hàng riêng gắn đúng `display_label`.
2. **[`Smurf/services/web-backend/src/modules/v2/v2.controller.ts`](../../../Smurf/services/web-backend/src/modules/v2/v2.controller.ts)**:
   - Bổ sung `lt.event_id` vào truy vấn `/api/v2/ai/ask` và đồng bộ bảng Markdown + phân biệt thiết bị trùng tên trong `buildLocalGroundedAnswer`.
3. **[`Smurf/services/web-frontend/src/app/components/MultiTenantDashboard.tsx`](../../../Smurf/services/web-frontend/src/app/components/MultiTenantDashboard.tsx)**:
   - Hiển thị khối bằng chứng AI (`data-testid="ai-verified-evidence-table"`) dưới dạng bảng có cấu trúc từng đầu dò (`display_label || display_code`), ẩn ID nội bộ nhạy cảm (`tenantId` / `device_id` UUID) khỏi giao diện người dùng.
4. **Kiểm thử mới:**
   - Mở rộng [`test_rag_v2_isolation.py`](../../../Smurf/services/agent-core/tests/test_rag_v2_isolation.py) (`test_10_pr46_per_probe_binding_matrix`: đảo thứ tự đúng cặp, ghép chéo hai câu, thiếu hàng, mâu thuẫn hai lần, cùng giá trị khác giờ, cùng giờ khác giá trị, hai thiết bị trùng tên không lộ UUID, một cũ một mới cùng khu, một khu không có hồ sơ).
   - Thêm [`test_pr46_two_probes_ui.mjs`](../../../Smurf/tools/iot-v2-test/test_pr46_two_probes_ui.mjs) kiểm thử giao diện Chrome thật.

## 3. Kết quả kiểm thử sau khi sửa

| Hạng mục | Lệnh chạy | Kết quả thực tế | Bằng chứng |
| --- | --- | --- | --- |
| Đối chứng GS13 (API) | `.\Smurf\services\agent-core\.venv\Scripts\python.exe -B -X utf8 docs/testing/iot-v2/review_after_pr45.py` | **OK 4/4** (`valid` dùng được LLM; `swapped devices`, `wrong verdict`, `swapped times` bị chặn & trả bảng xác thực, `exit=0`) | Output trực tiếp |
| Đối chứng GS06–GS10 | `review_after_pr37.py` + `review_after_pr41.py` | **5/5 OK** & **ALL OK** (`exit=0`) | Output trực tiếp |
| Đối chứng chấm điểm GS08 & GS11 | `review_pr37_grader.mjs` + `review_pr41_grader.mjs` | **5/5 PASS** & **7/7 PASS** (`exit=0`) | Output trực tiếp |
| Unit & Ma trận cạnh PR46 | `pytest -q Smurf/services/agent-core/tests/test_rag_v2_isolation.py` | **10/10 PASSED** (`exit=0`) | Output trực tiếp |
| Chrome thật PR46 (2 đầu dò cùng khu, 2 đầu dò trùng tên, đổi khu, không lộ ID nội bộ) | `node Smurf/tools/iot-v2-test/test_pr46_two_probes_ui.mjs` | **PASS** (`zeroRawUuidsVisible=true`, `zeroInternalTenantIdVisible=true`, `zoneSwitchClean=true`, `exit=0`) | [`pr46_ui_evidence.json`](pr46_ui_evidence.json) · [`pr46_two_probes_table_redacted.png`](pr46_two_probes_table_redacted.png) |
| Chrome thật đổi khu giữa chừng khi 1 Hz chạy (PR42) | `node Smurf/tools/iot-v2-test/test_pr42_live_drift_and_zone_switch.mjs` | **PASS** (`exit=0`) | Output trực tiếp |
| TypeScript BE & FE | `npx tsc --noEmit --incremental false` | **0 lỗi** cả 2 dịch vụ | Output trực tiếp |

## 4. Hạn chế còn tồn tại

- Bài `review_pr45_grader.mjs` (phía bộ chấm `ai_eval_grader.mjs`) và việc chạy lại bộ 8 câu Ollama thật (gồm `Q17`) được xử lý ở **PR47**.
- Chưa đo tần suất tự nhiên mà mô hình `qwen2.5:7b` tự sinh câu hoán đổi hai đầu dò trên một tập mẫu lớn; bài kiểm thử hiện xác nhận khả năng chặn và thay thế bằng bảng xác thực khi sai lệch xảy ra.

## 5. Cách quay lui (Rollback)

```powershell
git revert -m 1 <PR46_MERGE_COMMIT>
docker compose -p agrimind_v2_test -f docs/engineering/compose.v2-test.yaml up -d --build agent-core-v2 web-backend-v2 web-frontend-v2
```
