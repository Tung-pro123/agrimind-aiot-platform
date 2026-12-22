import unittest
from src.aggregators import crop_alerts


class CropTests(unittest.TestCase):
    def test_same_sample_different_profile(self):
        sample = [{"device_id": "SOIL_01", "soil_moisture": 42, "temperature": 60, "event_time": 12}]
        base = dict(name="A", stage="B", updatedAt=11000, soil=[45, 65])
        self.assertEqual(crop_alerts(base, sample)[0]["type"], "SOIL_MOISTURE_CRITICAL_LOW")
        self.assertEqual(crop_alerts(dict(base, soil=[20, 40]), sample)[0]["type"], "SOIL_MOISTURE_SATURATED")
        self.assertEqual(crop_alerts(dict(base, soil=[42, 60]), sample), [])
        self.assertEqual(crop_alerts(dict(base, updatedAt=13000), sample), [])

    def test_air_is_separate_from_soil(self):
        readings = [dict(device_id="WEATHER_01", temperature=31, humidity=50, event_time=10),
                    dict(device_id="SOIL_01", temperature=10, event_time=10)]
        profile = dict(name="A", stage="B", updatedAt=0, temperature=[20, 25], humidity=[55, 70])
        self.assertEqual([a["type"] for a in crop_alerts(profile, readings)], ["EXTREME_HEAT_ALERT", "LOW_AIR_HUMIDITY"])
