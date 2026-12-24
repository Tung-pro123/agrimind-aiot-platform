# PR37 · Kiểm chứng toàn trình người dùng, bộ đánh giá 20 câu tiếng Việt & Danh sách lỗi AI thực tế

Ngày: 24/12/2026 · Mốc trước sửa: `f2e4a87` · Phạm vi: `v2.controller.ts`, `agent-core/api/rag_v2.py`, `test_rag_v2_isolation.py`, `test_pr37_e2e_ux_and_ai.mjs`, `kich-ban-trinh-dien-3-phut.md`.

## 1. Cải tiến triển khai ở PR37

1. **Làm rõ câu hỏi mơ hồ theo khu & định dạng đơn vị chuẩn** ([rag_v2.py](../../../Smurf/services/agent-core/api/rag_v2.py), [v2.controller.ts](../../../Smurf/services/web-backend/src/modules/v2/v2.controller.ts)):
   - Truyền `zone_id` từ `/api/v2/ai/ask` xuống `agent-core-v2` và gắn `zone_id` cho từng thiết bị trong `farm_snapshot`.
   - Khi tài khoản có ≥ 2 khu với ngữ cảnh riêng và câu hỏi mơ hồ (`"Vì sao khu này cần kiểm tra?"`) mà chưa chỉ định khu, gắn cờ `needs_zone_clarification=true` và đưa mục **Cần làm rõ khu trồng trước khi kết luận** lên đầu câu trả lời lẫn prompt LLM.
   - Hiển thị đầy đủ nhãn tiếng Việt + đơn vị chuẩn (`%`, `°C`, `mm/h`, `m/s`, `L/phút`, `W`, `lux`) cạnh mã trường chuẩn.
   - Ghi rõ trạng thái **Chưa có hồ sơ cây trồng** (giữ nguyên số đo, không suy đoán ngưỡng), **Chưa có số đo thực (thiếu dữ liệu)** và **`auto_irrigation_triggered=false`** (chỉ khuyến nghị kiểm tra, không tự bật tưới).
2. **Kiểm thử đơn vị bổ sung:** `test_6_pr37_ambiguous_multi_zone_missing_profile_and_stale_data` trong [test_rag_v2_isolation.py](../../../Smurf/services/agent-core/tests/test_rag_v2_isolation.py) (**9/9 pytest PASS**).

## 2. Kết quả đi qua giao diện Chrome thật & các tình huống biên (`pr37_20q_eval.json`)

- **Thiết lập hai tài khoản trùng tên:**
  - **Tài khoản A (`Anh An`):** `Vườn Demo` gồm 2 khu — `Khu A` (**Cà chua `45–65%`**, `Độ ẩm 01` gửi 4 mẫu liên tiếp **`30%`** → mở `DRY_SOIL`) và `Khu A2` (**Nha đam `20–40%`**, `Độ ẩm 02` gửi 4 mẫu liên tiếp **`30%`** → **Trong ngưỡng**, không báo khô) + sổ tay riêng `A-NOTE-7711`.
  - **Tài khoản B (`Chị Bình`):** Trùng tên `Vườn Demo`, trùng `Khu A`, trùng `Độ ẩm 01` (**Nha đam `20–40%`**, gửi 4 mẫu liên tiếp **`70%`** → mở `WET_SOIL`) + sổ tay riêng `B-NOTE-8822`.
- **Ảnh chụp màn hình thật đã kiểm tra không chứa khóa bí mật hay dữ liệu rò rỉ:**
  - [01_onboarding_zone_mapping_redacted.png](01_onboarding_zone_mapping_redacted.png) — Trang `/settings` (chọn khu, ánh xạ JSON, mã Python HTTPS tách luồng PR33 & hướng dẫn thay khóa `401/403`).
  - [02_dashboard_tenant_a_two_zones_ai_redacted.png](02_dashboard_tenant_a_two_zones_ai_redacted.png) — Dashboard Anh An (`Khu A` `30%` Thấp hơn ngưỡng + cảnh báo `DRY_SOIL`, `Khu A2` `30%` Trong ngưỡng, biểu đồ).
  - [03_dashboard_tenant_b_same_name_isolated_redacted.png](03_dashboard_tenant_b_same_name_isolated_redacted.png) — Dashboard Chị Bình (cùng tên `Khu A` / `Độ ẩm 01`, chỉ có `70%` Cao hơn ngưỡng + `WET_SOIL`, `0` dữ liệu của A).
  - [04_dashboard_tenant_a_ai_clarification_redacted.png](04_dashboard_tenant_a_ai_clarification_redacted.png) — Khung AI trả lời `"Vì sao khu này cần kiểm tra?"` trong `229 ms`, hỏi làm rõ `Khu A` vs `Khu A2`, đủ đơn vị `%`/`°C`, giờ đo, khoảng ngưỡng và trích dẫn `[SRC-2]` sổ tay riêng.
- **8 tình huống biên đã kiểm chứng trực tiếp:**
  1. Mẫu **1 giờ trước** (`-3600s`, `28%`): `is_stale=true`, **không** phát cảnh báo `DRY_SOIL` tức thời, AI ghi rõ `[DỮ LIỆU CŨ · cách đây 60 phút]`.
  2. **Đổi hồ sơ giữa chừng** (`Cà chua 45–65%` → `Nha đam 20–40%` ở `Khu A`): cùng `30%` đổi ngay kết luận từ `THẤP hơn ngưỡng` sang `TRONG KHOẢNG ngưỡng`.
  3. **Chưa có hồ sơ cây (`Khu Chưa Hồ Sơ`):** giữ nguyên `30%`, ghi rõ chưa có hồ sơ cây để đánh giá ngưỡng.
  4. **Mất mạng / chưa có mẫu (`Khu Mất Mạng`):** ghi rõ thiếu dữ liệu, không bịa số đo.
  5. **Hủy yêu cầu (`AbortController`):** hủy sạch yêu cầu đang chờ.
  6. **Tắt LLM (`LLM_PROFILE=disabled`):** đạt `20/20` câu trong `18–24 ms`, cảm biến & cảnh báo bình thường.
  7. **Đổi tài khoản A → B trong cùng tab Chrome:** `0` dữ liệu của A sót lại khi chuyển sang B.
  8. **Không tự điều khiển tưới:** `auto_irrigation_triggered = false` trên 100% lượt hỏi.

## 3. Bảng chấm bộ 20 câu tiếng Việt (Tách riêng Tắt LLM vs Ollama `qwen2.5:7b` thật)

| Chế độ chạy | Số câu | Đúng số liệu & đơn vị | Đúng tài khoản & khu (`0` rò rỉ chéo) | Căn cứ & giải thích đạt | Độ mới / giờ đo đạt | Đạt cả 4 tiêu chí | Độ trễ (min / p50 / p95 / max) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **Tắt LLM · Ghép dữ liệu xác thực** (`LLM_PROFILE=disabled`) | **20** | **20/20** | **20/20** (`0` rò rỉ) | **20/20** | **20/20** | **20/20** | `18 / 19 / 24 / 24 ms` |
| **Ollama thật `qwen2.5:7b`** (`compose.v2-ollama.override.yaml`) | **8** câu trọng tâm | **7/8** | **7/8** (`0` rò rỉ chéo) | **6/8** | **8/8** | **5/8** (`8/8` sinh JSON thành công) | **`30,3 / 41,2 / 86,9 / 86,9 s`** |

*(Sau lượt chạy Ollama, đã xác minh khôi phục stack về mặc định `LLM_PROFILE=disabled`: `GET /health` → `llm_provider="disabled"`, `GET /api/v2/health` → `status="OK"`.)*

## 4. Danh sách tình huống AI Ollama `qwen2.5:7b` còn sai / giới hạn thực tế (trung thực từ `pr37_20q_eval.json`)

| Mã câu | Lỗi / Hạn chế quan sát được trên `qwen2.5:7b` thật | Nguyên nhân & Hướng khắc phục tiếp theo |
| --- | --- | --- |
| **Q03** (`54,3 s`, Tài khoản A hỏi `Khu A2`) | **Lẫn hồ sơ giữa 2 khu trong cùng một tài khoản:** `Khu A2` trồng Nha đam (`20–40%`, `30%` ổn định), nhưng mô hình 7B thấy cảnh báo `DRY_SOIL` của `Khu A` (`Cà chua 45–65%`) trong cùng ngữ cảnh nên kết luận nhầm `Khu A2` thấp hơn ngưỡng Cà chua và khuyên tưới. | Cần lọc trước `farm_snapshot.devices` và `openAlerts` theo đúng `zone_id` / tên khu được nêu trong câu hỏi trước khi đưa vào prompt LLM (không đổ cả hai khu khi người dùng đã chỉ rõ một khu). |
| **Q17** (`30,3 s`, mẫu cũ 1 giờ trước) | **Cắt cụt chuỗi trả lời trong JSON có cấu trúc:** `answer_vi` chỉ sinh `"Dữ liệu độ ẩm tại Khu Mẫu Cũ (Thiết bị"` rồi ngắt ngay trước dấu ngoặc kép của tên thiết bị `"Cảm biến Cũ 01"`. | Mô hình 7B đôi khi thoát chuỗi sớm khi gặp dấu ngoặc kép tiếng Việt trong JSON schema; cần làm sạch dấu ngoặc kép trong tên thiết bị đưa vào ngữ cảnh prompt và bổ sung kiểm tra độ dài tối thiểu (`len(ans_text) < 40` → fallback deterministic). |
| **Q11** (`39,7 s`, Tài khoản B hỏi `"Vì sao khu này cần kiểm tra?"`) | Giải thích đúng `Khu A`, `70%`, ngưỡng Nha đam `20–40%`, trích đúng `B-NOTE-8822`, **`0` rò rỉ từ A**, nhưng bỏ qua tên thiết bị `"Độ ẩm 01"` trong câu văn. | Hạn chế diễn đạt nhẹ; phần Pha 1 (`fast_only`) luôn hiển thị tên thiết bị chính xác ngay phía trên. |
| **Q01** (`86,9 s`, câu hỏi mơ hồ 2 khu) | Hỏi lại đúng `"Bạn muốn kiểm tra khu vực nào? Khu A2 hay Khu A?"` và nêu đúng `30%`, `20–40%`, `45–65%`, nhưng vẫn thêm câu thừa mâu thuẫn nhẹ (*"chưa có hồ sơ cụ thể cho Nha đam"*) và mất **`86,9 s`** (sát ngưỡng timeout `90 s`). | Xác nhận thực tế hiệu năng `qwen2.5:7b` CPU/laptop dao động **`30–87 s`** (p50 `41,2 s`); thiết kế 2 pha (hiển thị số đo tức thì `< 300 ms` + giải thích LLM tùy chọn có nút Hủy) là bắt buộc, không được chặn hiển thị cảm biến theo LLM. |

## 5. Tài liệu trình diễn & Quay lui

- **Kịch bản trình diễn 3 phút:** [kich-ban-trinh-dien-3-phut.md](kich-ban-trinh-dien-3-phut.md)
- **Lệnh chạy lại:** `node Smurf/tools/iot-v2-test/test_pr37_e2e_ux_and_ai.mjs` (đặt `PR37_RUN_OLLAMA=0` nếu chỉ chạy 20 câu tắt LLM).
- **Quay lui:** `git revert <merge-commit-pr37>` và build lại `web-backend-v2` + `agent-core-v2`.
