import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from src.config import settings
from src.mqtt_bridge import UniversalMQTTKafkaBridge
from src.processor import StreamProcessingEngine


class TelemetryPipelineTests(unittest.TestCase):
    def _run_pipeline(self, env_overrides):
        bridge = UniversalMQTTKafkaBridge()
        bridge.producer = Mock()
        reading = {
            'deviceCode': 'SOIL_01',
            'name': 'Soil probe',
            'timestamp': '2026-12-22T00:00:00Z',
            'metrics': {'soil_moisture': 30.5, 'available': True},
        }
        payloads = [reading, {'epoch': 1797897602000, 'devices': [{**reading, 'deviceCode': 'SOIL_02'}, None]}]
        for payload in payloads:
            bridge.on_message(None, None, SimpleNamespace(payload=json.dumps(payload).encode(), topic='telemetry'))
        bridge.on_message(None, None, SimpleNamespace(payload=b'invalid', topic='telemetry'))
        records = [call.kwargs['value'] for call in bridge.producer.send.call_args_list]

        with patch.dict(os.environ, env_overrides, clear=False):
            if 'CROP_DIR' in env_overrides and env_overrides['CROP_DIR'] == '':
                os.environ.pop('CROP_DIR', None)
            engine = StreamProcessingEngine()
            engine.producer = Mock()
            for record in records:
                engine.process_raw_event(record)
            engine.process_raw_event({'device_id': 'WEATHER_01', 'event_time': 1797897670, 'temperature': 29})
            windows = {
                call.kwargs['value']['station_id']: call.kwargs['value']
                for call in engine.producer.send.call_args_list
                if call.args[0] == settings.TOPIC_P
            }
        return records, windows

    def test_flat_and_nested_payloads_without_crop_profile(self):
        """Case 1: Without CROP_DIR, fallback default threshold (<35%) fires for SOIL_01."""
        records, windows = self._run_pipeline({'CROP_DIR': ''})
        self.assertEqual([record['event_time'] for record in records], [1797897600, 1797897602])
        self.assertEqual([record['station_id'] for record in records], ['SOIL_01', 'SOIL_02'])
        self.assertEqual(set(windows), {'SOIL_01', 'SOIL_02', 'device'})
        self.assertEqual(windows['SOIL_01']['device_name'], 'Soil probe')
        self.assertEqual(windows['SOIL_01']['record_count'], 1)
        self.assertEqual(windows['device']['metrics']['soil_moisture_avg'], 30.5)
        self.assertNotIn('timestamp_avg', windows['device']['metrics'])
        self.assertNotIn('available_avg', windows['device']['metrics'])
        self.assertEqual(windows['SOIL_01']['anomalies'][0]['type'], 'SOIL_MOISTURE_CRITICAL_LOW')

    def test_with_crop_profile_effective_before_sample(self):
        """Case 2: With crop profile effective before reading timestamp, profile alert fires."""
        with tempfile.TemporaryDirectory() as tmp:
            profile = {
                'name': 'Cà chua',
                'stage': 'Ra hoa',
                'soil': [45, 65],
                'temperature': [20, 32],
                'humidity': [55, 80],
                'updatedAt': 1797897500000,  # 100s BEFORE sample 1797897600
            }
            (Path(tmp) / 'zone-a.json').write_text(json.dumps(profile), encoding='utf-8')
            _, windows = self._run_pipeline({'CROP_DIR': tmp})
            self.assertEqual(len(windows['SOIL_01']['anomalies']), 1)
            self.assertEqual(windows['SOIL_01']['anomalies'][0]['type'], 'SOIL_MOISTURE_CRITICAL_LOW')
            self.assertIn('Cà chua', windows['SOIL_01']['anomalies'][0]['msg'])

    def test_with_crop_profile_newer_than_sample(self):
        """Case 3: Crop profile updated AFTER sample timestamp does not retroactively alert old sample."""
        with tempfile.TemporaryDirectory() as tmp:
            profile = {
                'name': 'Cà chua',
                'stage': 'Ra hoa',
                'soil': [45, 65],
                'temperature': [20, 32],
                'humidity': [55, 80],
                'updatedAt': 1797899999000,  # AFTER sample 1797897600
            }
            (Path(tmp) / 'zone-a.json').write_text(json.dumps(profile), encoding='utf-8')
            _, windows = self._run_pipeline({'CROP_DIR': tmp})
            self.assertEqual(windows['SOIL_01']['anomalies'], [])
