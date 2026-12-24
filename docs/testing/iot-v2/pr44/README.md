# PR44 · P1 · Sửa cách đo và đối soát trước khi tăng tải (GS12)

- **Branch:** `feat/pr44-audit-and-outbox-ms` (merge `--no-ff` vào `main` cục bộ)
- **Mục tiêu:** Khắc phục triệt để **GS12** trong [`ra-soat-sau-pr41.md`](../ra-soat-sau-pr41.md):
  1. Nâng cấp công cụ đối soát chỉ đọc (`audit_boot_reconciliation.mjs`) nhận dạng đúng cả schema PR36 và PR41, từ chối báo cáo lạ hoặc sai/thiếu `bootId`, không biến trường thiếu thành `0`, phân biệt đầy đủ các mốc kiểm đếm và đánh dấu `UNDETERMINED_NO_SERVER_INGRESS_LOG` khi thiếu log đầu vào phía máy chủ thay vì quy kết lỗi mạng từ phép trừ.
  2. Kiểm tra đối chiếu theo `(tenant_id, device_id, seq, event_id)` trên cả 3 bảng (`ingest_receipts`, `telemetry_raw`, `outbox`) để bắt được cả trường hợp hoán đổi `event_id` dù tổng số dòng và tập ID riêng biệt bằng nhau; bổ sung bộ fixture CI độc lập không phụ thuộc dữ liệu lịch sử trong DB thử.
  3. Sửa `OutboxRelayService` (`outbox-relay.service.ts`) dùng `Date.getTime()` thay cho `Date.parse(DateObject)`, chỉ parse chuỗi có múi giờ rõ ràng, trả `null` khi thiếu/không có múi giờ, và ghi nhận song song `dbMarkLagMs` (`published_at - created_at`) với `processAckLagMs` (`ackAtMs - created_at.getTime()`) trên **cùng tập ID hàng và cùng cửa sổ**.
  4. Bắt buộc cả CLI đối soát lẫn profiler lưu JSON trước khi thoát mã lỗi (`exit=1`) ở chế độ nghiệm thu khi thiếu số liệu, sai tổng, trượt ngưỡng, trùng, thiếu hoặc lẫn tài khoản.

## 1. Tái hiện trước khi sửa (Baseline tại `ee10737`)

Từ [`../pr42/baseline_before_pr42.json`](../pr42/baseline_before_pr42.json):
- `node docs/testing/iot-v2/review_pr41_audit.mjs`: **FAIL** (`clientAttempted=0`, `clientConfirmed=0`, `notSent=12000`, `savedButClientTimedOut=12000`, `wsDelivered=0`, `accountingEquationCheck=false`, `exit=1`) vì `audit_boot_reconciliation.mjs` chỉ đọc `completeness.tenantA/B` của PR36 và bỏ qua `accounting` của PR41.
- `outbox-relay.service.ts`: `Date.parse(r.created_at)` trên đối tượng `Date` mà driver `pg` trả về làm mất toàn bộ phần mili giây (ví dụ `.925+00` mất 925 ms), khiến `publishLagMs p95` trong PR41 bị đội giả lên `1,055–1,114 ms`.
- CLI đối soát và `run_pr41_load_profiler.mjs` không thoát mã lỗi khi trượt tiêu chí nghiệm thu.

## 2. Thay đổi đã triển khai

1. **[`Smurf/services/web-backend/src/modules/v2/outbox-relay.service.ts`](../../../Smurf/services/web-backend/src/modules/v2/outbox-relay.service.ts)**:
   - Export `parseOutboxCreatedAtMs(value)` giữ nguyên mili giây bằng `value.getTime()` cho `Date`, chỉ parse chuỗi ISO có múi giờ (`Z` hoặc `[+-]HH[:MM]`), trả `null` cho chuỗi thiếu múi giờ hoặc giá trị `null/undefined/Invalid Date`.
   - Sửa `UPDATE outbox ... RETURNING id, EXTRACT(EPOCH FROM (published_at - created_at)) * 1000.0 AS db_mark_lag_ms` và ghi nhận `OutboxLagSample` (`{ id, dbMarkLagMs, processAckLagMs }`) trên cùng tập ID hàng.
   - Export `summarizeOutboxLagWindow(samples)` trả về `dbMarkLagMs`, `processAckLagMs` và `lagComparisonWindow` (`sharedSampleCount`, `minId`, `maxId`, `medianDeltaProcessMinusDbMs`, `missingCreatedAtCount`) qua `GET /api/v2/metrics`.
2. **[`Smurf/tools/iot-v2-test/audit_boot_reconciliation.mjs`](../../../Smurf/tools/iot-v2-test/audit_boot_reconciliation.mjs)**:
   - Export `detectReportSchema`, `reconcileReportWithPgAudit`, `evaluateAuditAcceptance` và `auditBootId`.
   - Truy vấn SQL chỉ đọc bổ sung `tupleParity` kiểm tra `EXCEPT` trên 4-tuple `(tenant_id, device_id, seq, event_id)`, `swappedEventIdMismatches` và `crossTenantTableMismatches`.
   - Phân biệt `nominalExpected`, `notSent`, `clientAttempted`, `serverReceived` (`null` / `NOT_MEASURED`), `uniquePersistedInPg`, `committedAcrossAll3Tables`, `clientConfirmed`, `httpFailed`, `savedButClientTimedOut`, `unpersistedAfterAttempt`, `dropLocationStatus`, `wsDelivered`, `domObservedTotal` (`null` khi 0 trình duyệt), `lateArrivalsCount`.
   - CLI mặc định chế độ nghiêm ngặt (`--strict`, có thể chuyển `--inspect-only`): luôn ghi `--out` JSON trước khi thoát `1` nếu có lỗi.
3. **[`Smurf/tools/iot-v2-test/run_pr41_load_profiler.mjs`](../../../Smurf/tools/iot-v2-test/run_pr41_load_profiler.mjs)**:
   - Ghi nhận đầy đủ `serverOutboxDbMarkLag`, `serverOutboxProcessAckLag`, `serverOutboxLagComparisonWindow`, `serverReceived: null ("NOT_MEASURED")`, `dropLocationStatus`, `accountingEquationCheck`.
   - Luôn lưu JSON trước khi thoát; ở chế độ nghiệm thu mặc định (`STRICT_ACCEPTANCE=1`), thoát `exit=1` ngay khi `gateFailures.length > 0` (kể cả thiếu số liệu bắt buộc hoặc lỗi audit PG).
4. **Hai bộ kiểm thử độc lập mới:**
   - [`Smurf/tools/iot-v2-test/test_pr44_outbox_date_unit.mjs`](../../../Smurf/tools/iot-v2-test/test_pr44_outbox_date_unit.mjs)
   - [`Smurf/tools/iot-v2-test/test_pr44_audit_fixtures.mjs`](../../../Smurf/tools/iot-v2-test/test_pr44_audit_fixtures.mjs)

## 3. Kết quả kiểm thử sau khi sửa

| Hạng mục | Lệnh chạy | Kết quả thực tế | Bằng chứng |
| --- | --- | --- | --- |
| Đối chứng bước 08 (GS12) | `node docs/testing/iot-v2/review_pr41_audit.mjs` | **PASS** — khớp 100%: `nominalExpected=12000`, `clientAttempted=12000`, `clientConfirmed=12000`, `notSent=0`, `savedButClientTimedOut=0`, `wsDelivered=12000`, `accountingEquationCheck=true` (`exit=0`) | Output trực tiếp |
| CLI đối soát bước 08 (strict) | `node Smurf/tools/iot-v2-test/audit_boot_reconciliation.mjs --boot-id pr41-100d-staggered-my1gyell --report docs/testing/iot-v2/pr41/step_08_100dev_120s_0b_staggered_clean_loop.json --out docs/testing/iot-v2/pr44/audit_pr41_step08.json` | **PASS** (`exit=0`), `committedAll3Tables=12000`, `swappedEventIdMismatches=0`, `crossTenantTableMismatches=0`, `domObservedTotal=null` (`NOT_MEASURED_ZERO_BROWSERS`) | [`audit_pr41_step08.json`](audit_pr41_step08.json) |
| CLI đối soát PR36 (strict) | `node Smurf/tools/iot-v2-test/audit_boot_reconciliation.mjs --boot-id soak-mb-my1apa8k --report docs/testing/iot-v2/pr36/load_120s_100dev_10browsers.json --out docs/testing/iot-v2/pr44/audit_pr36_soak.json` | **Lưu JSON trước khi thoát `exit=1`** — ghi đúng `618` xác nhận, `1,524` đã lưu, `906` `LOST_RESPONSE_AFTER_COMMIT`, `10,476` `UNPERSISTED_AFTER_ATTEMPT(UNDETERMINED_NO_SERVER_INGRESS_LOG)`, `serverReceived=null` | [`audit_pr36_soak.json`](audit_pr36_soak.json) |
| 14 ca fixture CI độc lập + CLI lỗi | `node Smurf/tools/iot-v2-test/test_pr44_audit_fixtures.mjs` | **PASS** (`exit=0`): PR36, PR41, schema lạ, sai/thiếu `bootId`, thiếu số liệu, trùng, thiếu, **hoán đổi `event_id` cùng tổng**, HTTP lỗi, mất phản hồi sau commit, đến muộn, dừng sớm, 0 trình duyệt, lẫn tenant, CLI lưu JSON trước khi thoát `1` | Output trực tiếp |
| Unit giữ mili giây outbox + `pg` parser | `node Smurf/tools/iot-v2-test/test_pr44_outbox_date_unit.mjs` | **PASS** (`exit=0`): `.000/.001/.925/.999` ms trên `pg` type parser `1184`, chuỗi ISO `Z`/`+07:00`/`-05:00`, từ chối chuỗi không múi giờ & `null`, so `dbMarkLagMs` vs `processAckLagMs` cùng ID | Output trực tiếp |
| Profiler ca cố tình trượt (strict) | `LOAD_DEVICES=4 SOAK_DURATION_SEC=10 PR44_SIMULATE_GATE_FAIL=1 PR41_OUT_FILE=docs/testing/iot-v2/pr44/neg_profiler_fail.json node ...` | **Lưu JSON trước khi thoát `exit=1`** (`gatePassed=false`, `SIMULATED_PR44_GATE_FAILURE`) | [`neg_profiler_fail.json`](neg_profiler_fail.json) |
| Profiler đo sống outbox ms | `LOAD_DEVICES=4 SOAK_DURATION_SEC=10 PR41_OUT_FILE=docs/testing/iot-v2/pr44/smoke_4dev_10s_outbox_ms.json node ...` | **PASS** (`exit=0`, `40/40`): `outboxDbMarkLagP95=155.08 ms` vs `outboxProcessAckLagP95=158 ms` trên cùng 39 hàng (loại bỏ hoàn toàn sai số giả ~925 ms trước đó) | [`smoke_4dev_10s_outbox_ms.json`](smoke_4dev_10s_outbox_ms.json) |
| TypeScript check & rebuild | `npx tsc --noEmit --incremental false` + `nest build` + `docker compose up -d --build web-backend-v2` | **0 lỗi** (`exit=0`) | Container `web-backend-v2` khỏe |

## 4. Hạn chế còn tồn tại

- `serverReceived` (bộ đếm HTTP ingress trước khi ghi PostgreSQL) vẫn để là `null` (`NOT_MEASURED`) cho dữ liệu lịch sử PR36/PR41 vì các phiên chạy cũ không có nhật ký ingress riêng theo `boot_id`; do đó với các mẫu chưa vào DB trong PR36 (`10,476`), công cụ ghi trung thực `UNDETERMINED_NO_SERVER_INGRESS_LOG` và không tự quy kết do mạng hay máy chủ.
- PR44 chỉ kiểm thử profiler ở mức smoke 4 thiết bị × 10 giây; việc đo lại toàn tải 100 thiết bị × 120 giây (0, 4, 10 trình duyệt và hỏi AI đồng thời) thực hiện ở **PR45**.

## 5. Cách quay lui (Rollback)

```powershell
git revert -m 1 <PR44_MERGE_COMMIT>
docker compose -p agrimind_v2_test -f docs/engineering/compose.v2-test.yaml up -d --build web-backend-v2
```
