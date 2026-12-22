import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from src.services.message_broker import MessageBroker


class FuzzyTelemetryTests(unittest.TestCase):
    def setUp(self):
        self.broker = MessageBroker()
        self.predictor = SimpleNamespace(sensor_fields=['soil_moisture', 'level'], predict=lambda field, values: values[-1])
        self.fuzzy = Mock()

    def test_device_only_forecasts_measured_metrics(self):
        event = {'device_id': 'SOIL_01', 'window_type': 'TUMBLING_1M', 'metrics': {'soil_moisture_avg': 30}}
        for _ in range(9):
            self.assertIsNone(self.broker.process_telemetry(event, self.predictor, self.fuzzy))
        result = self.broker.process_telemetry(event, self.predictor, self.fuzzy)
        self.assertEqual(result['predictive'], {'soil_moisture': 30})
        self.assertIsNone(result['fuzzy'])
        self.fuzzy.process.assert_not_called()

    def test_composite_windows_supply_full_fuzzy_inputs(self):
        event = {'device_id': 'device', 'window_type': 'SLIDING_10M', 'metrics': {'soil_moisture_avg': 30, 'level_avg': 80}}
        self.fuzzy.process.return_value = {'decision': 'review'}
        for _ in range(9):
            self.assertIsNone(self.broker.process_telemetry(event, self.predictor, self.fuzzy))
        result = self.broker.process_telemetry(event, self.predictor, self.fuzzy)
        self.assertEqual(result['fuzzy'], {'decision': 'review'})
        self.fuzzy.process.assert_called_once_with({'soil_moisture': 30, 'level': 80})
