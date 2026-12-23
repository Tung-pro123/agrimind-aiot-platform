# PR30 · Bằng chứng đồng bộ thời gian chờ AI, hủy xuyên suốt & bảo vệ phiên

Ngày: 23/12/2026 · Môi trường: `agrimind_v2_test` (mặc định `LLM_PROFILE=disabled`, chế độ kiểm thử mô hình thật với `compose.v2-ollama.override.yaml` kết nối Ollama cục bộ `qwen2.5:7b`).

## 1. Bảng ngân sách thời gian đơn điệu có hiệu lực (CHỈ áp dụng trên `/api/v2/ai/ask`)

Không thay đổi thời gian chờ toàn cục của các tuyến ingest / telemetry / CRUD. Node HTTP `requestTimeout` mặc định 300 giây; nếu đặt reverse proxy (Caddy/Nginx) phía trước `web-backend-v2`, cấu hình đọc phản hồi phải ≥ `proxy_min_recommended_ms`.

| Chế độ cấu hình | Tệp cấu hình | Bước 1 (Số đo trực tiếp) NestJS / FE | Bước 2: Agent Core LLM (0 retry) | Bước 2: NestJS `/api/v2/ai/ask` | Bước 2: Frontend Chrome (tự đọc từ Bước 1) | Proxy khuyến nghị tối thiểu |
| --- | --- | --- | --- | --- | --- | --- |
| **Mặc định (CI / không Ollama)** | `docs/engineering/compose.v2-test.yaml` | `6 s` < `10 s` | `55 s` | `65 s` (+10s biên dự phòng) | `75 s` (+10s ngoài NestJS) | ≥ `85 s` |
| **Override Ollama cục bộ (`qwen2.5:7b`)** | `docs/engineering/compose.v2-ollama.override.yaml` | `6 s` < `10 s` | `90 s` | `105 s` (+15s biên dự phòng) | `115 s` (+10s ngoài NestJS) | ≥ `125 s` |

- NestJS tự kiểm tra và cưỡng bức `nest_route_ms >= agent_llm_ms + 10.000 ms`, trả trường `timeout_budget_ms` ở mọi phản hồi `/api/v2/ai/ask` (kể cả Bước 1 `fastOnly=true`), để Frontend luôn nhận đúng ngưỡng mới mà không lệch cấu hình.
- Số lần gọi LLM cho mỗi câu hỏi giới hạn tối đa `1` (`max_retries=0`, `max_llm_attempts=1`).

## 2. Cơ chế hủy xuyên suốt & bảo vệ phiên

- **Browser → NestJS → Agent Core → Ollama:**
  1. Bấm **Hủy** (hoặc chuyển tài khoản / đăng xuất) gọi `AbortController.abort()`, tăng `aiReqTokenRef`, thoát trạng thái đang tải (`aiLoading=false`) và giữ nguyên số đo cảm biến trực tiếp của Bước 1 trên màn hình.
  2. NestJS (`v2.controller.ts`) lắng nghe `req.on('aborted')` & `res.on('close')`, hủy `fetch` lên Agent Core qua `AbortSignal.any([AbortSignal.timeout(routeTimeoutMs), clientAbort.signal])` và ghi log `[NestJS AI Cancel] correlation_id=...`.
  3. Agent Core (`api/rag_v2.py`) theo dõi `await request.is_disconnected()`, kích hoạt `cancel_event`, đóng socket `httpx.AsyncClient` tới Ollama (`agent_core/llm/openai_compat.py`) qua `asyncio.Task.cancel()` mà **không** tăng bộ đếm lỗi `CircuitBreaker`.
  4. **Giới hạn khách quan:** Đóng socket TCP khiến Ollama cục bộ dừng sinh token ở phía máy chủ HTTP Go; với nhà cung cấp bên thứ ba không tôn trọng đóng kết nối, kết nối vẫn bị chặn tối đa tại `RAG_LLM_TIMEOUT_SEC` (0 lần thử lại).
- **Đổi tài khoản / đăng xuất / thu hồi quyền (`401`/`403`):**
  - `MultiTenantDashboard.tsx` xóa ngay toàn bộ dữ liệu riêng của phiên cũ (`aiAnswer`, `devices`, `alerts`, `history`, bộ đệm WS) khi đổi tài khoản hoặc đăng xuất, và xóa sạch snapshot cũ khi Bước 2 nhận `401/403`.

## 3. Kết quả kiểm thử (tách rõ mô phỏng đồng hồ giả vs dịch vụ thật + Ollama thật)

### A. Mô phỏng đồng hồ giả (Fake Clock) — `pr30_timeouts_and_cancel.json` (Phần 1)
- **Cấu hình cũ lệch ngưỡng (`FE=80s, Agent=90s, Nest=95s`):**
  - `79 s`: hoàn tất LLM bình thường.
  - `81 s`, `89 s`: tái hiện đúng lỗi hủy sớm ở trình duyệt (`client_timeout_direct_data`) trước khi Agent Core hết hạn 90s.
  - `91 s`, `96 s`: giữ số liệu Bước 1, thoát trạng thái đang xử lý.
- **Cấu hình Ollama mới đồng bộ (`90s < 105s < 115s`):**
  - `89 s`: `llm_generated_grounded` (PASS).
  - `91 s`: Agent Core trả `llm_fallback_deterministic` ở `90.12s` trước hạn NestJS `105s`, giữ đủ số liệu `31.5%`.
  - `104 s` (giả lập Agent Core treo) → `llm_generated_grounded`; `106 s` → NestJS trả `rule_fallback_llm_offline` ở `105.12s` trước hạn FE `115s`.
  - `114 s` (giả lập Agent+NestJS treo) → `llm_generated_grounded`; `116 s` → FE tự fallback `client_timeout_direct_data` ở `115.12s`, giữ số liệu trực tiếp và thoát loading.
- **Cấu hình mặc định mới (`55s < 65s < 75s`):** Kiểm chứng đủ `54, 56, 64, 66, 74, 76 s` — **PASS**.
- **Tình huống biên:** Dừng Ollama (`370 ms` fallback), bấm Hủy (`cancelled` + giữ dữ liệu trực tiếp), hỏi lại Q2 chặn Q1 muộn ghi đè, đổi tài khoản A→B giữa lúc chờ (xóa sạch A, không lẫn sang B), thu hồi `403` giữa chừng (xóa sạch snapshot cũ) — **PASS**.

### B. Dịch vụ thật + Chrome thật (`pr30_timeouts_and_cancel.json` Phần 2 & `pr30_live_ollama_e2e.json`)
- **Hủy trực tiếp (`correlation_id=pr30-cancel-my0a36ue`):** Client hủy trong `11 ms`, `nestLoggedUpstreamAbort=true`, `agentCoreLoggedDisconnect=true`, `agentCoreClosedProviderSocket=true`.
- **Chuyển tài khoản A → B trên Chrome thật giữa lúc chờ:** Đã thấy số đo A (`33.4%`) → đăng xuất A, đăng nhập B → chỉ thấy số đo B (`77.8%`), `0` rò rỉ dữ liệu A.
- **Lượt dùng mô hình thật Ollama cục bộ `qwen2.5:7b` (`pr30_live_ollama_e2e.json`):**
  - Lượt lạnh (Cold start): Bước 1 hiện số liệu `164 ms` → giải thích LLM hoàn tất `63.299 ms` (`3` trích dẫn, `0` rò rỉ chéo).
  - Lượt ấm (Warm): Bước 1 hiện số liệu `253 ms` → giải thích LLM hoàn tất `39.432 ms` (`3` trích dẫn, `0` rò rỉ chéo).
  - Bấm Hủy + hỏi câu Q2: chặn Q1 ghi đè thành công.
  - 2 người dùng song song + thu hồi A giữa chừng: A nhận `403`, B nhận `llm_generated_grounded` (`53.908 ms`, `3` trích dẫn, `0` rò rỉ).
  - Trả stack về mặc định `LLM_PROFILE=disabled`: ingest `202`, AI trả `grounded_deterministic_llm_off` trong `133 ms`, ngân sách mặc định xác nhận `55s < 65s < 75s`.

## 4. Lệnh tái chạy & Hoàn nguyên cấu hình

```powershell
# Bật override Ollama cục bộ
docker compose -p agrimind_v2_test -f docs/engineering/compose.v2-test.yaml -f docs/engineering/compose.v2-ollama.override.yaml up -d --build web-backend-v2 agent-core-v2 web-frontend-v2

# Chạy bộ đồng hồ giả + hủy trực tiếp + đổi tài khoản A->B
node Smurf/tools/iot-v2-test/test_pr30_ai_timeouts_and_cancel.mjs

# Chạy E2E Ollama thật (tự trả stack về mặc định LLM_PROFILE=disabled ở bước cuối)
$env:PR25_OUT_FILE="docs/testing/iot-v2/pr30/pr30_live_ollama_e2e.json"
node Smurf/tools/iot-v2-test/test_pr25_dashboard_ollama_e2e.mjs

# Hoàn nguyên thủ công về mặc định (tắt LLM) bất kỳ lúc nào:
docker compose -p agrimind_v2_test -f docs/engineering/compose.v2-test.yaml up -d agent-core-v2 web-backend-v2
```
