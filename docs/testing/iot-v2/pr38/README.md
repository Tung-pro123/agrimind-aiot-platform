# PR38 · Chọn đúng khu trồng từ giao diện đến câu trả lời (Khắc phục GS06)

- **Nhánh triển khai**: `feat/pr38-strict-zone-scoping` (tách từ mốc `8f8e160`)
- **Mục tiêu**: Khắc phục triệt để **GS06** — không để người trồng nha đam ở `Khu A2` nhận nhầm ngưỡng `Cà chua`, cảnh báo `Khu A`, hay tài liệu khác khu/khác cây khi hỏi riêng một khu.

## 1. Tệp đã thay đổi / bổ sung

- `Smurf/services/agent-core/api/rag_v2.py`:
  - Bổ sung `_resolve_zone_scope(...)` nhận diện tên khu có ranh giới Unicode/chữ-số-gạch nối (`Khu A` ≠ `Khu A2` ≠ `Khu A20` ≠ `Khu A-2`, hỗ trợ viết hoa, nhiều dấu cách, `Khu vực ...`).
  - Xử lý rõ 7 trạng thái: `SINGLE_ZONE`, `MULTI_ZONE_COMPARE`, `AMBIGUOUS_ZONE`, `UNKNOWN_ZONE`, `ZONE_CONFLICT`, `AMBIGUOUS_DUPLICATE_ZONE_NAME`, `NO_ZONES`.
  - Lọc chặt `devices`, `openAlerts` (`_filter_snapshot_for_zones`) và lọc tài liệu riêng khác khu + tài liệu công khai khác cây (`_filter_chunks_for_zone`) trước khi lắp `evidence`, câu trả lời xác định và `user_prompt` gửi LLM.
- `Smurf/services/web-backend/src/modules/v2/zone-scope.util.ts` & `Smurf/services/web-backend/src/modules/v2/v2.controller.ts`:
  - Xác thực `zoneId` qua UUID + PostgreSQL RLS (trả HTTP `404` nếu `zoneId` không thuộc tenant hiện tại).
  - Nạp toàn bộ danh mục `zones` của tenant (bao gồm khu chưa gắn thiết bị và khu trùng tên giữa 2 trang trại).
  - Lọc cảnh báo theo phạm vi khu **trước `LIMIT 10`** (và `ROW_NUMBER() OVER (PARTITION BY ...)` khi so sánh nhiều khu) để `>10` cảnh báo ở `Khu A` không che khuất `1` cảnh báo ở `Khu A2`.
  - Áp dụng đồng bộ toàn bộ quy tắc trên cho `buildLocalGroundedAnswer(...)` khi `agent-core` tạm ngưng.
- `Smurf/services/web-frontend/src/app/components/MultiTenantDashboard.tsx`:
  - Nạp danh mục khu từ `/api/v2/farms` (gồm cả khu trống và khu trùng tên giữa 2 vườn), hiển thị rõ bộ chọn `data-testid="ai-zone-select"` và nhãn phạm vi `data-testid="ai-scope-badge"`.
  - Gửi cùng `zoneId` cho cả lượt lấy số liệu (`fastOnly: true`) và lượt giải thích (`fastOnly: false`).
  - Đổi khu khi đang chờ AI tự động `abort()` lượt cũ và bỏ phản hồi trễ; hiển thị khối bằng chứng có cấu trúc `data-testid="ai-verified-evidence"`.
- Kiểm thử bổ sung:
  - `Smurf/services/agent-core/tests/test_rag_v2_isolation.py` (`test_7_pr38_strict_zone_scoping_matrix`).
  - `Smurf/tools/iot-v2-test/test_pr38_zone_scoping.mjs`.

## 2. Kết quả kiểm thử trước và sau khi sửa

### Trước khi sửa (mốc `8f8e160` — xem `baseline_before_pr38.json`)
- `python docs/testing/iot-v2/review_after_pr37.py`: **1/5 PASS, 4 FAIL** (`test_explicit_zone_filters_devices_and_alerts`, `test_zone_in_text_excludes_other_zone_from_model`, `test_unknown_zone_not_mistaken_for_a_prefix`, `test_incomplete_answer_is_not_marked_grounded`).
- Phát hiện thêm khi chạy E2E thực tế: tài liệu công khai của cây khác (`guide:01-ca-chua-cham-soc`, `forum:1`) từng lọt vào truy vấn đơn khu `Khu A2` (`Nha đam`) và khu trống không gán cây (`Khu Trống`).

### Sau khi sửa PR38
- `Smurf\services\agent-core\.venv\Scripts\python.exe docs\testing\iot-v2\review_after_pr37.py`:
  - **4/4 ca GS06 đạt** (`test_control_request_without_zone`, `test_explicit_zone_filters_devices_and_alerts`, `test_zone_in_text_excludes_other_zone_from_model`, `test_unknown_zone_not_mistaken_for_a_prefix`).
  - Ca còn lại (`test_incomplete_answer_is_not_marked_grounded`) thuộc phạm vi **GS07 / PR39**.
- `Smurf\services\agent-core\.venv\Scripts\python.exe -m pytest Smurf\services\agent-core\tests\test_rag_v2_isolation.py -v`: **7/7 PASS**.
- `npx tsc --noEmit --incremental false` ở `web-backend` và `web-frontend`: **exit 0**.
- `node Smurf/tools/iot-v2-test/test_pr38_zone_scoping.mjs` (chi tiết trong `pr38_evidence.json`): **PASS**:
  - Ca cũ (`30%` ở cả `Khu A` và `Khu A2`) và ca mới (`17%` ở `Khu A`, `30%` ở `Khu A2`): hỏi `Khu A2` chỉ trả `Khu A2` (`Nha đam 20–40%`, `TRONG KHOẢNG`), `0` cảnh báo `Khu A`, không lọt `Cà chua`.
  - `zoneId` chéo tenant trả `404`.
  - Bài thử SQL `12` cảnh báo mở mới hơn ở `Khu A` + `1` cảnh báo mở cũ hơn ở `Khu A2`: lọc trước `LIMIT 10` vẫn trả đủ `1` cảnh báo của `Khu A2` cả khi gọi theo `zoneId` lẫn theo tên trong câu hỏi.
  - Tạm dừng `agent-core-v2` (`docker pause`): `buildLocalGroundedAnswer` của NestJS giữ nguyên quy tắc `SINGLE_ZONE`, `UNKNOWN_ZONE`, `ZONE_CONFLICT`, `AMBIGUOUS_DUPLICATE_ZONE_NAME`, khu trống `0` thiết bị và `auto_irrigation_triggered=false`.
  - Chrome thực tế (`localhost:13000`): xác nhận đủ 4 câu hỏi (`Độ ẩm Khu A2 thế nào?`, `Vì sao Khu A cần kiểm tra?`, `Còn Khu A20?`, `So sánh Khu A với Khu A2`), xung đột lựa chọn UI, Stage 1 & Stage 2 gửi cùng `zoneId`, đổi khu khi đang chờ Stage 2 hủy (`abort`) và bỏ phản hồi cũ, đổi tài khoản A → B không giữ khu/dữ liệu cũ.

## 3. Giới hạn & Cách quay lui

- **Giới hạn**: Ca chặn câu sinh cụt/mâu thuẫn của LLM (`GS07`) và chấm chạy thực tế Ollama 20 câu sẽ được xử lý tiếp ở **PR39** và **PR40**.
- **Cách quay lui**: `git revert -m 1 <merge-commit-pr38>` và build lại `agent-core-v2`, `web-backend-v2`, `web-frontend-v2` bằng `docker compose -p agrimind_v2_test -f docs/engineering/compose.v2-test.yaml up -d --build`.
