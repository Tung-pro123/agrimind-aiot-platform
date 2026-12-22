import json
import time
import logging
from uuid import uuid4
import paho.mqtt.client as mqtt
from kafka import KafkaProducer
from src.config import settings
from src.telemetry import normalize_reading

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] (Universal-MQTT-Bridge) %(message)s")
logger = logging.getLogger("mqtt_bridge")

class UniversalMQTTKafkaBridge:
    """
    Enterprise Domain-Agnostic MQTT to Redpanda Kafka Ingestion Bridge.
    Supports TCP, TLS, and WebSocket Secure (WSS) protocols (port 443).
    Automatically unpacks both flat payloads & BTC nested 'devices' array payloads.
    """
    def __init__(self):
        self.producer = None
        self.mqtt_client = None
        self.is_running = False

    def init_kafka(self):
        retries = 20
        while retries > 0:
            try:
                self.producer = KafkaProducer(
                    bootstrap_servers=settings.KAFKA_BOOTSTRAP_SERVERS.split(","),
                    value_serializer=lambda v: json.dumps(v).encode("utf-8"),
                    key_serializer=lambda k: str(k).encode("utf-8") if k else None,
                    acks=1
                )
                logger.info(f"✓ Connected to Redpanda Kafka Cluster at {settings.KAFKA_BOOTSTRAP_SERVERS}")
                return
            except Exception as e:
                logger.warning(f"Waiting for Redpanda ({settings.KAFKA_BOOTSTRAP_SERVERS})... {e}")
                time.sleep(2)
                retries -= 1
        raise RuntimeError("Failed to connect MQTT bridge to Redpanda after retries")

    def on_connect(self, client, userdata, flags, rc, properties):
        if rc == 0:
            logger.info(f"✓ Connected to Contest MQTT Broker ({settings.MQTT_BROKER_HOST}:{settings.MQTT_BROKER_PORT})")
            client.subscribe(settings.MQTT_TOPIC_WEATHER)
            logger.info(f"✓ Subscribed to MQTT Topic Pattern: {settings.MQTT_TOPIC_WEATHER}")
        else:
            logger.error(f"❌ MQTT Connection failed with Return Code: {rc}")

    def on_message(self, client, userdata, msg):
        try:
            data = json.loads(msg.payload)
            if not isinstance(data, dict):
                return
        except (UnicodeDecodeError, json.JSONDecodeError):
            logger.warning("Ignoring invalid MQTT telemetry JSON on %s", msg.topic)
            return

        received_at = time.time()
        devices = data.get("devices")
        if isinstance(devices, list):
            envelope = {key: value for key, value in data.items() if key != "devices"}
            readings = ({**envelope, **device} for device in devices if isinstance(device, dict))
        else:
            readings = (data,)
        for reading in readings:
            record = normalize_reading(reading, msg.topic.rsplit("/", 1)[-1] or "DEV_UNKNOWN", received_at)
            record.update(protocol="MQTT_WSS" if settings.MQTT_TRANSPORT == "websockets" and settings.MQTT_USE_TLS
                          else "MQTT", mqtt_topic=msg.topic, ingestion_time=received_at)
            try:
                self.producer.send(settings.TOPIC_RAW, key=record["device_id"], value=record)
            except Exception:
                logger.exception("Could not enqueue MQTT telemetry for Kafka")

    def start(self):
        self.init_kafka()
        self.is_running = True

        client_id = f"smurf-bridge-{uuid4().hex[:12]}"
        self.mqtt_client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=client_id,
                                       transport=settings.MQTT_TRANSPORT)
        if settings.MQTT_TRANSPORT == "websockets":
            self.mqtt_client.ws_set_options(path=settings.MQTT_WS_PATH)
        if settings.MQTT_USE_TLS:
            self.mqtt_client.tls_set()

        if settings.MQTT_USERNAME:
            self.mqtt_client.username_pw_set(settings.MQTT_USERNAME, settings.MQTT_PASSWORD)

        self.mqtt_client.on_connect = self.on_connect
        self.mqtt_client.on_message = self.on_message

        host = settings.MQTT_BROKER_HOST.replace("wss://", "").replace("ws://", "").replace("http://", "").replace("https://", "").split("/")[0]

        logger.info(f"Connecting to Contest MQTT Broker at {host}:{settings.MQTT_BROKER_PORT}...")

        while self.is_running:
            try:
                self.mqtt_client.connect(host, settings.MQTT_BROKER_PORT, keepalive=60)
                self.mqtt_client.loop_forever()
            except Exception as e:
                logger.warning(f"MQTT Broker disconnected ({e}). Retrying in 5 seconds...")
                time.sleep(5)

    def stop(self):
        self.is_running = False
        if self.mqtt_client:
            self.mqtt_client.disconnect()
        if self.producer:
            self.producer.flush()
            self.producer.close()
        logger.info("Universal MQTT Bridge stopped.")

if __name__ == "__main__":
    bridge = UniversalMQTTKafkaBridge()
    bridge.start()
