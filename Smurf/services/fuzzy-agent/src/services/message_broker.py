import json
import logging
import math
import threading
import time
from collections import defaultdict, deque
from pathlib import Path
from uuid import uuid4

from kafka import KafkaConsumer, KafkaProducer
from src.core.config import Config

logger = logging.getLogger(__name__)


class MessageBroker:
    def __init__(self):
        self.brokers = Config.REDPANDA_BROKERS.split(',')
        self.producer = None
        self.producer_lock = threading.Lock()
        self.device_buffers = defaultdict(lambda: defaultdict(lambda: deque(maxlen=10)))

    def publish_message(self, topic, message):
        try:
            with self.producer_lock:
                if self.producer is None:
                    self.producer = KafkaProducer(bootstrap_servers=self.brokers,
                                                  value_serializer=lambda value: json.dumps(value).encode('utf-8'),
                                                  max_block_ms=3000)
                producer = self.producer
            producer.send(topic, message).get(timeout=5)
            return True
        except Exception:
            logger.warning("Fuzzy result could not be published to Kafka topic %s", topic)
            return False

    def process_config_message(self, data):
        rules = data.get('fuzzy_rules')
        if not isinstance(rules, list) or any(not isinstance(rule, str) for rule in rules):
            return
        from src.api import routes
        from src.fuzzy.agent import FuzzyAgent

        path = Path(routes.fuzzy_agent.db_service.db_path)
        replacement = FuzzyAgent(rules=rules)
        if replacement.irrigation_ctrl is None:
            logger.warning("Ignoring update with no executable fuzzy rules")
            return
        temporary = path.with_suffix('.tmp')
        temporary.write_text(json.dumps(rules, indent=2, ensure_ascii=False), encoding='utf-8')
        temporary.replace(path)
        routes.fuzzy_agent = replacement

    def process_telemetry(self, data, predictor, fuzzy):
        device_id = data.get('device_id') or data.get('station_id')
        metrics = data.get('metrics')
        window_type = data.get('window_type', '')
        if not isinstance(device_id, str) or not isinstance(metrics, dict) or not isinstance(window_type, str):
            return
        if not window_type.startswith(('SLIDING_', 'TUMBLING_')):
            return

        buffer = self.device_buffers[device_id, window_type]
        histories = {}
        predictions = {}
        for field in predictor.sensor_fields:
            value = metrics.get(f'{field}_avg')
            if type(value) not in (int, float) or not math.isfinite(value):
                continue
            buffer[field].append(value)
            if len(buffer[field]) == 10:
                histories[field] = list(buffer[field])
                predictions[field] = predictor.predict(field, histories[field])
        if not predictions:
            return
        # Field devices only report their own metrics. Derive irrigation advice
        # when the composite window provides a complete set of measurements.
        fuzzy_output = fuzzy.process(predictions.copy()) if len(predictions) == len(predictor.sensor_fields) else None
        return {
            'task_id': str(uuid4()), 'device_id': device_id, 'input_data': histories,
            'predictive': predictions, 'fuzzy': fuzzy_output, 'window_type': window_type,
            'source': 'kafka_sliding_window' if window_type.startswith('SLIDING_') else 'kafka_tumbling_window',
        }

    def start_consuming(self):
        from src.api import routes

        while True:
            consumer = None
            try:
                consumer = KafkaConsumer(Config.INPUT_TOPIC, Config.CONFIG_TOPIC,
                                         bootstrap_servers=self.brokers, group_id='ai_group', auto_offset_reset='latest')
                for message in consumer:
                    try:
                        data = json.loads(message.value)
                        if not isinstance(data, dict):
                            continue
                        if message.topic == Config.CONFIG_TOPIC:
                            self.process_config_message(data)
                        elif message.topic == Config.INPUT_TOPIC:
                            result = self.process_telemetry(data, routes.predictive_service, routes.fuzzy_agent)
                            if result:
                                self.publish_message(Config.OUTPUT_TOPIC, result)
                    except Exception:
                        logger.exception("Fuzzy agent could not process a Kafka message")
            except Exception:
                logger.warning("Fuzzy Kafka consumer disconnected, retrying in five seconds")
            finally:
                if consumer is not None:
                    consumer.close()
            time.sleep(5)

    def start_consumer_thread(self):
        threading.Thread(target=self.start_consuming, daemon=True).start()


broker = MessageBroker()
