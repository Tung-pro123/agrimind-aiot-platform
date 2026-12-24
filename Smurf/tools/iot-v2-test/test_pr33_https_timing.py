#!/usr/bin/env python3
"""PR33 Verification & Evidence Generator for GS03 (Decoupled 1Hz/10s HTTPS Sampler & Sender).

Executes the EXACT Python code emitted by `generateV2OneHzSnippet("python", ...)`
under the deterministic two-thread `VirtualClock` and exports detailed timing reports:
  - actual acquisition instants (`measured_at` / monotonic sec),
  - inter-measurement intervals,
  - server receipt timestamps,
  - per-category stats (`measured`, `pending`, `saved`, `retries`, `conflicts`,
    `permanent_errors`, `rejected`, `dropped_gap_count`, `missed_ticks`, `auth_revoked`),
  - fixed worker thread count (`threads_created == 1`).
"""
from __future__ import annotations

import json
import sys
import types
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_pr13_retry import load_snippet, run_https_sim

OUT_PATH = Path(__file__).resolve().parents[3] / "docs/testing/iot-v2/pr33/pr33_evidence.json"


def summarize_case(name: str, ns: dict) -> dict:
    acq = ns["_sim"]["acquisition_times"]
    gaps = [round(acq[i] - acq[i - 1], 3) for i in range(1, len(acq))]
    log = ns["_sim"]["server_receipt_log"]
    return {
        "name": name,
        "threadsCreated": ns["_sim"]["threads_created"],
        "stats": dict(ns["stats"]),
        "pendingRemaining": len(ns["pending"]),
        "actualAcquisitionTimesSec": acq[:25],
        "acquisitionCount": len(acq),
        "interMeasurementGapsSec": gaps[:24],
        "serverReceiptSamples": log[:15],
        "serverReceiptCount": len(log),
    }


def main() -> None:
    snippet_1s = load_snippet("python", sample_interval_sec=1)
    snippet_10s = load_snippet("python", sample_interval_sec=10)
    esp32_snippet = load_snippet("esp32", sample_interval_sec=1)

    cases = {}

    # 1. Control 50 ms at 1 Hz
    ns_50 = run_https_sim(
        snippet_1s,
        10.0,
        lambda now, item: (0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")),
    )
    assert ns_50["_sim"]["acquisition_times"] == list(range(10))
    assert ns_50["_sim"]["threads_created"] == 1
    cases["fast_50ms_1hz"] = summarize_case("50ms control (1 Hz)", ns_50)

    # 2. Slow 2.8s HTTP on seq=0 at 1 Hz (GS03 core repro)
    ns_2800 = run_https_sim(
        snippet_1s,
        10.0,
        lambda now, item: (2.8 if item["seq"] == 0 else 0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")),
    )
    assert ns_2800["_sim"]["acquisition_times"] == list(range(10))
    assert ns_2800["_sim"]["threads_created"] == 1
    assert ns_2800["stats"]["saved"] == 10
    cases["slow_2800ms_1hz"] = summarize_case("2.8s slow HTTP on seq=0 (1 Hz)", ns_2800)

    # 3. Timeout after server commit (lost response -> resend exact payload -> HTTP 200 duplicate)
    server_db: dict[tuple[str, int], dict] = {}
    dropped_once = {"flag": False}

    def timeout_after_save(now, item):
        req_exc = sys.modules["requests"].RequestException
        key = (item["boot_id"], item["seq"])
        if item["seq"] == 0 and not dropped_once["flag"]:
            dropped_once["flag"] = True
            server_db[key] = dict(item)
            return 3.0, req_exc("timeout after server persisted")
        if key in server_db:
            assert server_db[key] == item, "Retry modified original immutable sample!"
            return 0.05, types.SimpleNamespace(status_code=200, headers={}, text="DUPLICATE_IGNORED")
        server_db[key] = dict(item)
        return 0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")

    ns_to = run_https_sim(snippet_1s, 14.0, timeout_after_save)
    assert ns_to["_sim"]["acquisition_times"] == list(range(14))
    assert ns_to["stats"]["retries"] == 1
    assert ns_to["stats"]["saved"] == len(server_db) == 14
    cases["timeout_lost_response_after_save_1hz"] = {
        **summarize_case("3.0s timeout after server save (idempotent 200)", ns_to),
        "uniqueServerRows": len(server_db),
    }

    # 4. 30-second network outage + recovery at 1 Hz (catch-up faster than sampling, <=2 req/s)
    out_db: dict[tuple[str, int], dict] = {}
    out_post_times: list[float] = []

    def outage_30s(now, item):
        req_exc = sys.modules["requests"].RequestException
        if 5.0 <= now < 35.0:
            return 0.2, req_exc("network down")
        out_post_times.append(round(now, 3))
        out_db[(item["boot_id"], item["seq"])] = dict(item)
        return 0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")

    ns_out = run_https_sim(snippet_1s, 95.0, outage_30s)
    assert ns_out["_sim"]["acquisition_times"] == list(range(95))
    assert ns_out["stats"]["pending"] == 0
    assert ns_out["stats"]["dropped_gap_count"] == 0
    assert ns_out["stats"]["saved"] == len(out_db) == 95
    # Verify catch-up pacing respects MIN_SEND_INTERVAL_SEC=0.5s (<= 2 req/s)
    post_gaps = [round(out_post_times[i] - out_post_times[i - 1], 3) for i in range(1, len(out_post_times))]
    min_post_gap = min(post_gaps) if post_gaps else None
    assert min_post_gap is not None and min_post_gap >= 0.499
    cases["outage_30s_recovery_1hz"] = {
        **summarize_case("30s outage + recovery (1 Hz)", ns_out),
        "uniqueServerRows": len(out_db),
        "minPostIntervalSec": min_post_gap,
    }

    # 5. Process stall (+4s jump at t=1): records missed_ticks=4, zero synthetic backfill
    ns_stall = run_https_sim(
        snippet_1s,
        10.0,
        lambda now, item: (0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")),
        stall_at={1.0: 4.0},
    )
    assert ns_stall["_sim"]["acquisition_times"] == [0.0, 5.0, 6.0, 7.0, 8.0, 9.0]
    assert ns_stall["stats"]["missed_ticks"] == 4
    assert ns_stall["stats"]["measured"] == 6
    cases["process_stall_no_synthetic_samples"] = summarize_case("Process stall +4s (no fake backfill)", ns_stall)

    # 6. Bounded queue overflow (340s offline > MAX_PENDING=300)
    ns_ovf = run_https_sim(
        snippet_1s,
        340.0,
        lambda now, item: (0.1, sys.modules["requests"].RequestException("offline")),
    )
    assert len(ns_ovf["pending"]) <= 300
    assert ns_ovf["stats"]["dropped_gap_count"] >= 39
    cases["queue_overflow_bounded_300"] = summarize_case("340s outage bounded queue (MAX_PENDING=300)", ns_ovf)

    # 7. Status code matrix: 409 conflict, 429 JSON retry_after_sec, 503 retry, 401 auth revocation
    attempts: dict[int, int] = {}
    matrix_saved: dict[int, dict] = {}

    def status_matrix(now, item):
        seq = item["seq"]
        attempts[seq] = attempts.get(seq, 0) + 1
        if seq == 0:
            return 0.05, types.SimpleNamespace(status_code=409, headers={}, text="SEQ_CONFLICT")
        if seq == 1 and attempts[seq] == 1:
            resp = types.SimpleNamespace(status_code=429, headers={}, text='{"retry_after_sec":2}')
            resp.json = lambda: {"retry_after_sec": 2}
            return 0.05, resp
        if seq == 2 and attempts[seq] == 1:
            return 0.05, types.SimpleNamespace(status_code=503, headers={}, text="BACKPRESSURE")
        if seq == 3:
            return 0.05, types.SimpleNamespace(status_code=401, headers={}, text="KEY_REVOKED")
        matrix_saved[seq] = item
        return 0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")

    ns_mat = run_https_sim(snippet_1s, 12.0, status_matrix)
    assert ns_mat["stats"]["conflicts"] == 1
    assert ns_mat["stats"]["permanent_errors"] == 1
    assert ns_mat["stats"]["rejected"] == 2
    assert ns_mat["stats"]["retries"] == 2
    assert ns_mat["stats"]["saved"] == len(matrix_saved) == 2  # seq 1 & seq 2
    assert ns_mat["stats"]["auth_revoked"] is True
    assert 3 not in matrix_saved and 4 not in matrix_saved
    cases["status_matrix_409_429_503_401"] = {
        **summarize_case("HTTP 409 / 429 / 503 / 401 revocation", ns_mat),
        "attemptsBySeq": attempts,
    }

    # 8. 10-second interval with 2.8s slow HTTP & 30s outage
    ns_10s_slow = run_https_sim(
        snippet_10s,
        100.0,
        lambda now, item: (2.8 if item["seq"] == 0 else 0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")),
    )
    assert ns_10s_slow["_sim"]["acquisition_times"] == [i * 10 for i in range(10)]
    assert ns_10s_slow["stats"]["saved"] == 10
    cases["slow_2800ms_10s_interval"] = summarize_case("2.8s slow HTTP (10s interval)", ns_10s_slow)

    ns_10s_out = run_https_sim(
        snippet_10s,
        100.0,
        lambda now, item: (0.2, sys.modules["requests"].RequestException("down"))
        if 15.0 <= now < 45.0
        else (0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")),
    )
    assert ns_10s_out["_sim"]["acquisition_times"] == [i * 10 for i in range(10)]
    assert ns_10s_out["stats"]["pending"] == 0
    assert ns_10s_out["stats"]["saved"] == 10
    cases["outage_30s_10s_interval"] = summarize_case("30s outage + recovery (10s interval)", ns_10s_out)

    evidence = {
        "pr": "PR33",
        "issue": "GS03",
        "verifiedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "environment": "Offline deterministic 2-thread VirtualClock executing exact generateV2OneHzSnippet('python', ...) output",
        "passed": True,
        "cases": cases,
        "esp32StaticInspection": {
            "decoupledFreeRtosSenderTask": "xTaskCreatePinnedToCore" in esp32_snippet and "senderTask" in esp32_snippet,
            "mutexProtectedQueue": "xSemaphoreCreateMutex" in esp32_snippet,
            "stallMissedTicksTracked": "missedTicksCount" in esp32_snippet,
            "ramRingBufferCap": 30,
            "compiledWithToolchain": False,
            "hardwareBoardVerified": False,
            "note": "arduino-cli/pio/g++ not installed on Windows host and no physical ESP32 board attached (T16 remains CHUA KIEM CHUNG).",
        },
    }
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(evidence, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"PASS PR33 ({len(cases)} cases) -> {OUT_PATH}")


if __name__ == "__main__":
    main()
