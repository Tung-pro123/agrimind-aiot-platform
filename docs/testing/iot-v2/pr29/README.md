# PR29 · Bằng chứng đo chính xác DOM theo ID mẫu, cảnh báo 30 chu kỳ & cổng nghiệm thu nghiêm ngặt

Ngày: 23/12/2026 · Môi trường: `agrimind_v2_test` (`13000 / 18000 / 15432`, HTTP/WS cục bộ — chưa bật TLS công khai).

## 1. Thay đổi đã triển khai

1. **Định danh mẫu chính xác trong DOM (`Smurf/services/web-frontend/src/app/components/MultiTenantDashboard.tsx`):**
   - Gắn `data-event-id`, `data-boot-id`, `data-seq`, `data-received-at`, `data-event-time`, `data-rendered-at-ms`, `data-coalesced-ids` lên thẻ thiết bị (`[data-testid="device-card-<deviceId>"]`), thống nhất giữa tải REST ban đầu, khung WebSocket và lúc kết nối lại (`loadSnapshot`), đồng thời chặn snapshot REST cũ ghi đè mẫu WS mới hơn. Không đưa khóa thiết bị hay thông tin xác thực vào DOM.
   - Ghi nhận bằng chứng gộp trong cửa sổ gom 1 giây (`pendingCoalescedRef`: `oldEventId->newEventId`) để chứng minh khi mẫu cũ bị mẫu mới hơn thay thế trước khi React commit.
   - Gắn `data-alert-id`, `data-alert-signal`, `data-alert-status`, `data-alert-device`, `data-alert-ack-at`, `data-alert-close-reason`, `data-alert-last-seen`, `data-alert-resolved-at` lên cả thẻ cảnh báo mở và cảnh báo đã đóng; tăng tốc đồng bộ cảnh báo sau sự kiện `ALERT_V2` (ngay lập tức + 120 ms + 450 ms).
2. **Thư viện đối soát DOM & WebSocket (`Smurf/tools/iot-v2-test/load_reconciler_lib.mjs`):**
   - `DomObservationAccountant`: phân tách đầy đủ `domObserved + provenCoalesced + timedOut + unexplainedMissing === accepted`, chỉ tính `provenCoalesced` khi chuỗi thay thế dẫn tới `event_id` thực sự đã xuất hiện trong DOM và mới hơn mẫu cũ; đo `newestValueAgePerSecMs` và `clockSkewMs`.
   - `evaluateDomAcceptance`: khi `MEASURE_DOM=0` trả về `status: "NOT_MEASURED"` (`passed: null`, hoặc `false` khi `REQUIRE_DOM_MEASUREMENT=1`) — không quy thành mất bản tin; khi `MEASURE_DOM=1` từ chối PASS nếu `unexplainedMissing > 0`, `timedOut > 0`, tỷ lệ quan sát trực tiếp `< 50%` hoặc p95/p99 vượt ngưỡng.
   - `ChunkedWsTracker`: phát hiện khung WS đến sau `takeChunk` (`WS_LATE_AFTER_TAKE_CHUNK`) mà không tái tạo map (0 rò rỉ RAM) và tách trùng khung WS.
3. **Bộ phát tải & đối soát (`Smurf/tools/iot-v2-test/run_load_1hz.mjs`, `test_pr26_reconciler_scale.mjs`):**
   - Chuyển `psqlQuery` sang `execFile` bất đồng bộ (khắc phục lỗi nghẽn event loop ~5 giây khi chốt lô giữa lượt chạy).
   - Chờ toàn bộ HTTP đang bay thuộc lô `chunkIdx` hoàn tất trước khi chốt lô; kiểm tra tình trạng sống thực tế (`stillOpenAtEnd`, `disconnectedCount`, `zeroFrameClients`) của tất cả phiên WS phụ; hỗ trợ tạm dừng & tiếp tục giữa hai tiến trình thực tế (`LOAD_STOP_AFTER_SEC` + `LOAD_RESUME_FROM_CHECKPOINT=1`).
   - Thêm biến `SCALE_OUT_FILE` cho `test_pr26_reconciler_scale.mjs` để không ghi đè bằng chứng PR26.

## 2. Kết quả kiểm thử (phân tách rõ mô phỏng/unit vs dịch vụ thật + Chrome)

### A. Kiểm thử đơn vị, âm tính & khôi phục hai tiến trình (`pr29_dom_accounting_and_resume.json`)
- **Đơn vị & mô phỏng (`DomObservationAccountant`, `ChunkedWsTracker`):**
  - `70,10%`, 2 mẫu giá trị giống hệt liên tiếp, chuỗi `125` mẫu (`> 99s`): `125/125` quan sát chính xác, `0` thiếu.
  - Chuỗi gộp có bằng chứng (`e-0 -> e-1 -> e-2` với `e-2` trong DOM) vs gộp không có bằng chứng (`e-3 -> e-4` chưa render): từ chối PASS chính xác (`unexplainedMissing=2`).
  - Tab đơ `1/120`, bỏ qua đo (`MEASURE_DOM=0` -> `NOT_MEASURED`), render muộn `> 5s` (`timedOut=1`), khung WS đến sau `takeChunk` (`activeChunkMapSize=0`, `lateAfterTakeChunk=1`), trùng WS, rò rỉ chéo tenant: **PASS**.
- **Dịch vụ thật + Chrome thật:**
  - Tải REST ban đầu (`70,10%`) → mẫu WS thứ hai cùng giá trị `70,10%` → reload trang → ngắt mạng trình duyệt gửi mẫu thứ ba rồi nối lại: khớp `data-event-id / data-boot-id / data-seq` 100%, `domSecretLeakDetected=false`.
  - Lệnh CLI âm tính cố tình đơ tab (`DOM_SIMULATE_FREEZE_AFTER_N=1`, `STRICT_ACCEPTANCE=1`): **trả mã lỗi `1`**, `browserDom.status="FAIL"`, `domObserved=1`, `unexplainedMissing=11`.
  - Lệnh CLI âm tính bỏ qua đo DOM bắt buộc (`MEASURE_DOM=0`, `REQUIRE_DOM_MEASUREMENT=1`, `STRICT_ACCEPTANCE=1`): **trả mã lỗi `1`**, `browserDom.status="NOT_MEASURED"`, vẫn giữ `completenessPgPct=100%`, `completenessWsPct=100%`.
  - Chạy **hai tiến trình Node độc lập** (`0..9` tạm dừng -> `10..19` nạp checkpoint chạy tiếp): đối soát tích lũy `200/200` (100% PG, 100% WS, `0` thiếu/trùng).

### B. Thử dịch vụ thật 120 giây · 100 thiết bị · 1 Hz (`pr29_exact_dom_120s_100dev.json`) — so với PR26
| Chỉ số | PR26 (`pr26/load_100dev_120s_sustained.json`) | PR29 (`pr29_exact_dom_120s_100dev.json`) |
| --- | --- | --- |
| Bản tin đối soát (A / B) | 9.600 / 2.400 (100%) | 9.600 / 2.400 (100%, 0 thiếu/thừa/trùng) |
| 48 phiên WS phụ | Chỉ đếm tổng khung | `48/48` sống đến cuối, `0` ngắt, `0` khung rỗng (`min=2.401`, `max=9.600`) |
| Schedule lag p95 | 14 ms | `15 ms` (max `16 ms`, ngưỡng ≤ 250 ms) |
| Ghi bền vững PG p95 (A / B) | 125 / 145 ms | `115 / 145 ms` (ngưỡng ≤ 500 ms) |
| WS đầu cuối p95 / p99 (A / B) | 305 / 475 ms (A), 335 / 485 ms (B) | `210 / 350 ms` (A), `250 / 420 ms` (B) |
| **Đo DOM Chrome (1 thiết bị theo dõi)** | `108/120` theo chuỗi chữ (12 mẫu chưa rõ) | **`118` trực tiếp (`98,33%`) + `2` gộp có bằng chứng (`seq 1→2`, `seq 9→10`) + `0` quá hạn + `0` chưa giải thích = `100%` giải trình** |
| **Độ trễ server → DOM (p50 / p95 / p99)** | p95 `565 ms` (thiếu 12 mẫu) | **p50 `315 ms` · p95 `340 ms` · p99 `355 ms`** (ngưỡng ≤ 2.000 / 5.000 ms) |
| Tuổi số đo mới nhất / Sai lệch đồng hồ | Chưa đo | Tuổi p50 `1.025 ms`, p95 `1.075 ms` · Skew trung vị `0 ms` |

### C. Thử dịch vụ thật 30 chu kỳ cảnh báo xen kẽ A & B tới Chrome DOM (`pr29_alert_dom_30cycles.json`)
- Dữ liệu thời tiết mô phỏng có nhãn `simulation_id`, chạy xen kẽ song song giữa tài khoản A và tài khoản B trên 2 trình duyệt Chrome thật (`60` chu kỳ đầy đủ = `240` chuyển trạng thái, `0` rò rỉ cảnh báo chéo tài khoản).

| Giai đoạn (từ `received_at` máy chủ → hiện trong Chrome DOM) | Tenant A p50 / p95 / max (n=30) | Tenant B p50 / p95 / max (n=30) | Ngưỡng p95 |
| --- | --- | --- | --- |
| `OPEN RAIN` (sau mẫu xác nhận thứ 3) | 165 / **310** / 353 ms | 180 / **295** / 311 ms | ≤ 2.000 ms |
| `ACK` (xác nhận đã đọc) | 26 / **39** / 39 ms | 25 / **40** / 42 ms | ≤ 2.000 ms |
| `LEVEL_CHANGED` (`RAIN → STORM`) | 205 / **340** / 354 ms | 230 / **340** / 342 ms | ≤ 2.000 ms |
| `RECOVERED` (`STORM → CLOSED`) | 170 / **295** / 304 ms | 170 / **275** / 282 ms | ≤ 2.000 ms |

## 3. Lệnh tái chạy

```powershell
# 1. Bộ đơn vị, Chrome reload/reconnect, CLI âm tính & khôi phục 2 tiến trình
node Smurf/tools/iot-v2-test/test_pr29_dom_accounting.mjs

# 2. 30 chu kỳ cảnh báo RAIN -> ACK -> STORM -> RECOVERED xen kẽ A & B trên 2 Chrome thật
node Smurf/tools/iot-v2-test/test_pr29_alert_dom_cycles.mjs

# 3. 120s 100 thiết bị 1 Hz với đối soát DOM theo ID chính xác & cổng nghiêm ngặt
$env:LOAD_DEVICES="100"; $env:LOAD_DURATION_SEC="120"; $env:CHUNK_SEQ_SIZE="60"; $env:EXTRA_WS_SESSIONS="48"; $env:MEASURE_DOM="1"; $env:REQUIRE_DOM_MEASUREMENT="1"; $env:STRICT_ACCEPTANCE="1"; $env:ORDER_MODE="a_first"; $env:LOAD_OUT_FILE="docs/testing/iot-v2/pr29/pr29_exact_dom_120s_100dev.json"
node Smurf/tools/iot-v2-test/run_load_1hz.mjs

# 4. Kiểm tra lại bộ giả lập 250k mà không ghi đè PR26
$env:SCALE_OUT_FILE="docs/testing/iot-v2/pr29/pr29_reconciler_250k_check.json"
node Smurf/tools/iot-v2-test/test_pr26_reconciler_scale.mjs
```

## 4. Giới hạn còn mở & Quy trình quay lui

- **Chưa đo ở PR29:** Nhiều trình duyệt Chrome thật song song (`50` phiên trình duyệt thật) và chạy dài 30 phút / 8 giờ thuộc phạm vi **PR31**; giao thức công khai TLS trên Internet chưa kiểm chứng.
- **Quay lui:** Các thay đổi PR29 chỉ bổ sung thuộc tính `data-*` trên DOM frontend và mở rộng bộ kiểm thử tải (`Smurf/tools/iot-v2-test/`), không thay đổi lược đồ DB hay API backend; có thể quay lui an toàn bằng `git revert <merge-commit-pr29>` và build lại `web-frontend-v2`.
