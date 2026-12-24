# PR35 · Bằng chứng sửa GS05 (Hàm chấm nghiệm thu chặt cho bài tải nhiều trình duyệt)

Ngày: 24/12/2026 · Mốc trước sửa: `cf649c0` · Phạm vi: `load_reconciler_lib.mjs`, `run_multi_browser_soak.mjs`, `test_pr35_soak_gate.mjs`, `review_pr31_gate.mjs`.

## 1. Tái hiện trước khi sửa (`baseline_before_pr35.json`)

- Lệnh: `node docs/testing/iot-v2/review_pr31_gate.mjs` tại `cf07598`
- Kết quả: 2 đối chứng đúng, **5 tình huống bị chấm đạt nhầm**:
  1. Thừa 1 hàng `outbox` (`extraInOutboxCount=1`)
  2. Trùng 1 biên nhận (`dupInReceiptsCount=1`)
  3. Không còn phiên chạy liên tục (`continuousSessions.length=0`)
  4. `serverPersistA.p95 = 650 ms` (> `500 ms`)
  5. `wsEndToEndB.p99 = 5.500 ms` (> `5.000 ms`)

## 2. Thay đổi triển khai

1. **Tách hàm chấm dùng chung `evaluateMultiBrowserSoakAcceptance(report, requirements)`** trong [load_reconciler_lib.mjs](../../../Smurf/tools/iot-v2-test/load_reconciler_lib.mjs):
   - Trả về kết quả tổng, danh sách mã lỗi chi tiết, danh sách chỉ số thiếu (`NOT_MEASURED`), và chi tiết 5 nhóm tiêu chí: `diskAndDuration`, `isolation`, `completeness`, `latencies`, `browserSessions`.
   - Đối soát chặt cả 2 tài khoản (`tenantA`, `tenantB`): `nominal`, `accepted`, `unacceptedNominalCount`, `failed`, `serverEventIdCollisions`, `receiptsInPg`, `persistedInPg`, `outboxInPg`, `wsDeliveredUnique`, toàn bộ bộ đếm thiếu / thừa / trùng nghiệp vụ (`missing*`, `extra*`, `dup*`) và `lateAfterTakeChunkCount`. Phân biệt thử lại hợp lệ khỏi trùng nghiệp vụ DB.
   - Kế thừa đầy đủ ngưỡng `04-nghiem-thu.md` & PR29: `scheduleLag p95 <= 250 ms`, `serverPersist p95 <= 500 ms`, `wsEndToEnd p95 <= 2.000 ms / p99 <= 5.000 ms`, từng phiên trình duyệt liên tục có `accepted > 0`, `domObserved > 0`, `unexplainedMissing == 0`, `timedOut == 0`, `directDomObservedPct >= 50%`, `DOM p95 <= 2.000 ms / p99 <= 5.000 ms`, bất biến hạch toán chính xác.
   - Bắt buộc `perBrowserSessions.length === expectedSessions`, có ít nhất 1 phiên liên tục (trừ chế độ đối chứng 0 trình duyệt `allowZeroBrowsers: true` gắn nhãn `browserSessions.status = "NOT_MEASURED"`), kiểm tra `durationSecExecuted >= durationSecRequested`, đối chiếu danh tính `expectedBootId` / `expectedDeviceId`, và xác minh bằng chứng ngắt/nối mạng thực tế (`disconnectProof`).
2. **Nâng cấp [run_multi_browser_soak.mjs](../../../Smurf/tools/iot-v2-test/run_multi_browser_soak.mjs):**
   - Dùng trực tiếp `evaluateMultiBrowserSoakAcceptance`, trả mã thoát khác 0 khi chưa đạt.
   - Chờ hoàn tất lệnh CDP `await s.setOffline(true)` và `await s.setOffline(false)`, đo `outageDurationMs`, ghi `firstPostReconnectEventId`, `firstPostReconnectBootId`, `firstPostReconnectSeq`, `firstPostReconnectObservedAt`, `recoveryMs`, `finalEventId`, `finalBootId`, `finalSeq`.
   - Ghi bổ sung phân loại lỗi HTTP theo trạng thái (`httpFailuresByStatus`), khung WS đến muộn (`lateAfterTakeChunkCount`), bộ nhớ ảo (`hostVirtualMemUsedMb`) & CPU máy chủ/máy khách, và hỗ trợ `BROWSER_SESSIONS=0` cho PR36.
3. **Cập nhật [review_pr31_gate.mjs](../review_pr31_gate.mjs):** thay thế đoạn `vm.runInNewContext(cut(...))` bằng `import { evaluateMultiBrowserSoakAcceptance }`.

## 3. Kết quả kiểm thử sau sửa (`pr35_evidence.json` & `pr35_live_disconnect_proof_smoke.json`)

- **`node docs/testing/iot-v2/review_pr31_gate.mjs`:** **7/7 PASS** (giữ nguyên `m2_4browsers_120s_100dev.json` làm đối chứng `true`; cả 6 ca lỗi đều trả `false`).
- **`node Smurf/tools/iot-v2-test/test_pr35_soak_gate.mjs`:** **18/18 PASS** + kiểm tra mã thoát CLI khác 0:
  - Báo cáo 10 phiên (`m2_10browsers_120s_100dev.json`): **FAIL** với **49 mã lỗi chi tiết theo số đo** (`HTTP_FAILED:756`, `HTTP_FAILED:217`, `scheduleLag:3975ms>250ms`, `wsEndToEndA:43750ms>2000ms`, `DOM_P95_EXCEEDED`, `UNEXPLAINED_MISSING`, ...).
  - Các ca mới đều **FAIL** đúng lý do: thiếu thời lượng (`90s<120s`), phiên 0 mẫu (`ZERO_ACCEPTED_SAMPLES`), ngắt mạng giả (`OFFLINE_COMMAND_NOT_COMPLETED`, `outageDurationMs=0`), sai `bootId` (`FOREIGN_BOOT_IDS`), sai `deviceId` (`WRONG_DEVICE_ID`), khung WS muộn (`WS_LATE_AFTER_TAKE_CHUNK:2`), xung đột ID (`SERVER_EVENT_ID_COLLISIONS:1`), thiếu chỉ số (`NOT_MEASURED`), thiếu số phiên trình duyệt (`3!=4`).
  - Chế độ 0 trình duyệt (`allowZeroBrowsers: true`): gắn nhãn `browserSessions.status = "NOT_MEASURED"`, vẫn chấm chặt tải máy chủ & WS.
- **Chạy kiểm chứng trực tiếp trên Chrome thật (`pr35_live_disconnect_proof_smoke.json`, 10 thiết bị × 20s × 4 Chrome tách biệt, 2 phiên ngắt mạng 3s):**
  - **PASS** với `160/160` A + `40/40` B (`0` thiếu/thừa/trùng/rò rỉ/khung muộn), `continuousWorstP95DomMs = 394 ms`, 2/2 phiên ngắt mạng có `offlineCommandCompleted=true`, `reconnectCommandCompleted=true`, `outageDurationMs=3011 ms`, `firstPostReconnectEventId` khớp `bootId`, `recoveryMs=238 ms`.

## 4. Quay lui

Chỉ sửa thư viện chấm và công cụ kiểm thử trong `Smurf/tools/iot-v2-test/` cùng hồ sơ `docs/testing/iot-v2/pr35/`; quay lui bằng `git revert <merge-commit-pr35>`.
