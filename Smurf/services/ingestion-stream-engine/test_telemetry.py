import json
import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from src.config import settings
from src.mqtt_bridge import UniversalMQTTKafkaBridge
from src.processor import StreamProcessingEngine


class TelemetryPipelineTests(unittest.TestCase):
    def test_flat_and_nested_payloads_emit_separate_device_windows(self):
        bridge = UniversalMQTTKafkaBridge()
        bridge.producer = Mock()
        reading = {
            'deviceCode': 'SOIL_01', 'name': 'Soil probe', 'timestamp': '2026-12-22T00:00:00Z',
            'metrics': {'soil_moisture': 30.5, 'available': True},
        }
        payloads = [reading, {'epoch': 1797897602000, 'devices': [{**reading, 'deviceCode': 'SOIL_02'}, None]}]
        for payload in payloads:
            bridge.on_message(None, None, SimpleNamespace(payload=json.dumps(payload).encode(), topic='telemetry'))
        bridge.on_message(None, None, SimpleNamespace(payload=b'invalid', topic='telemetry'))
        records = [call.kwargs['value'] for call in bridge.producer.send.call_args_list]
        self.assertEqual([record['event_time'] for record in records], [1797897600, 1797897602])
        self.assertEqual([record['station_id'] for record in records], ['SOIL_01', 'SOIL_02'])

        engine = StreamProcessingEngine()
        engine.producer = Mock()
        for record in records:
            engine.process_raw_event(record)
        engine.process_raw_event({'device_id': 'WEATHER_01', 'event_time': 1797897670, 'temperature': 29})
        windows = {
            call.kwargs['value']['station_id']: call.kwargs['value']
            for call in engine.producer.send.call_args_list if call.args[0] == settings.TOPIC_P
        }
        self.assertEqual(set(windows), {'SOIL_01', 'SOIL_02', 'device'})
        self.assertEqual(windows['SOIL_01']['device_name'], 'Soil probe')
        self.assertEqual(windows['SOIL_01']['record_count'], 1)
        self.assertEqual(windows['device']['metrics']['soil_moisture_avg'], 30.5)
        self.assertNotIn('timestamp_avg', windows['device']['metrics'])
        self.assertNotIn('available_avg', windows['device']['metrics'])
        self.assertEqual(windows['SOIL_01']['anomalies'][0]['type'], 'SOIL_MOISTURE_CRITICAL_LOW')
