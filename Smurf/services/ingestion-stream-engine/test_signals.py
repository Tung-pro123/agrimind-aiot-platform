import unittest
from src.signals import SignalDetector


class TestSignals(unittest.TestCase):
    def test_measurements_and_run_isolation(self):
        detector = SignalDetector()
        def observe(t, wind, rain=50, run="one"):
            return detector.observe(dict(simulation_id=run, device_id="WEATHER_01",
                                         event_time=t, wind_speed=wind, rainfall=rain))
        for t in range(1, 7):
            self.assertIsNone(observe(t, 25, 0))
        self.assertIsNone(observe(7, 20))
        self.assertIsNone(observe(8, 20))
        self.assertIsNone(observe(8, 20))
        self.assertIsNone(observe(9, 20, run="two"))
        self.assertIsNone(observe(10, 20, run="two"))
        self.assertEqual(observe(11, 20, run="two")["signal"], "STORM")
        self.assertIsNone(observe(12, 20, run="two"))
        self.assertIsNone(observe(13, 4))
        self.assertIsNone(observe(14, 4))
        self.assertIsNone(observe(20, 4))
        self.assertIsNone(observe(21, 4))
        self.assertEqual(observe(22, 4)["signal"], "RAIN")
