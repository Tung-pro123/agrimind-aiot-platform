import json
import sys
import unittest
from pathlib import Path

CONTRACTS_DIR = Path(__file__).resolve().parents[2] / "contracts"
if str(CONTRACTS_DIR) not in sys.path:
    sys.path.insert(0, str(CONTRACTS_DIR))

from validate_v2 import validate_telemetry_event_v2  # noqa: E402


class TelemetryContractV2Tests(unittest.TestCase):
    def test_shared_fixtures_match_schema(self):
        fixtures = json.loads((CONTRACTS_DIR / "fixtures" / "telemetry_v2_fixtures.json").read_text("utf-8"))
        for item in fixtures["valid"]:
            ok, errors = validate_telemetry_event_v2(item["event"])
            self.assertTrue(ok, f"Expected valid fixture {item['case']}, got errors: {errors}")

        for item in fixtures["invalid"]:
            ok, errors = validate_telemetry_event_v2(item["event"])
            self.assertFalse(ok, f"Expected invalid fixture {item['case']} to fail")
            self.assertTrue(
                any(item["expected_reason"] in err for err in errors),
                f"Fixture {item['case']}: expected '{item['expected_reason']}' in {errors}",
            )


if __name__ == "__main__":
    unittest.main()
