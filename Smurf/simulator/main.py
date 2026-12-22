import json
import logging
import random
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Lock, Thread
from uuid import uuid4
from pathlib import Path
import paho.mqtt.client as mqtt
try:
    from kafka import KafkaProducer
except ImportError:
    KafkaProducer = None
import os

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] (AgriSimulator) %(message)s")
logger = logging.getLogger("simulator")

STATIONS_FILE = Path(__file__).parent / "data" / "stations.json"

KAFKA_BROKERS = os.getenv("KAFKA_BOOTSTRAP_SERVERS", "localhost:9092")
MQTT_HOST = os.getenv("MQTT_BROKER_HOST", "localhost")
MQTT_PORT = int(os.getenv("MQTT_BROKER_PORT", "1883"))
MQTT_TRANSPORT = os.getenv("MQTT_TRANSPORT", "tcp")
MQTT_USE_TLS = os.getenv("MQTT_USE_TLS", "false").lower() in ("true", "1", "yes")
MQTT_WS_PATH = os.getenv("MQTT_WS_PATH", "/mqtt")
MQTT_USER = os.getenv("MQTT_USERNAME", "")
MQTT_PASS = os.getenv("MQTT_PASSWORD", "")
MQTT_TOPIC = os.getenv("MQTT_TOPIC_WEATHER", "hackathon/smurf/test/telemetry")
MQTT_BASE_TOPIC = MQTT_TOPIC.removesuffix("/#").removesuffix("/+")
TOPIC_RAW = os.getenv("TOPIC_RAW", "topic_raw")
SIMULATOR_TRANSPORT = os.getenv("SIMULATOR_TRANSPORT", "mqtt")
MODES = ("normal", "storm", "rain", "drought", "pump_fault", "paused")


def serve_controls(simulator):
    # Private Compose network only. Never accept arbitrary sensor payloads or destinations.
    class Handler(BaseHTTPRequestHandler):
        def reply(self, status, data):
            body = json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path != "/state":
                return self.send_error(404)
            self.reply(200, simulator.snapshot())

        def do_POST(self):
            mode = self.path.removeprefix("/mode/")
            if not self.path.startswith("/mode/") or mode not in MODES:
                return self.send_error(400)
            simulator.set_mode(mode)
            self.reply(200, simulator.snapshot())

    server = HTTPServer(("0.0.0.0", 8081), Handler)
    Thread(target=server.serve_forever, daemon=True).start()

class SmartAgriSimulator:
    """
    Simulates 6 Smart Agriculture devices for SEAL Hackathon Track B:
    - SOIL_01: soil_moisture (%), temperature (°C)
    - WEATHER_01: temperature (°C), humidity (%)
    - PUMP_01: flow_rate (L/min), power (W)
    - PH_01: ph (pH)
    - TANK_01: level (%)
    - SUN_01: lux (lx)
    """
    def __init__(self):
        self.lock = Lock()
        self.set_mode("normal")
        self.devices = self._load_devices()
        self.mqtt_client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2,
                                       client_id=f"smurf-agri-sim-{uuid4().hex[:12]}",
                                       transport=MQTT_TRANSPORT)
        if MQTT_USER:
            self.mqtt_client.username_pw_set(MQTT_USER, MQTT_PASS)
        if MQTT_TRANSPORT == "websockets":
            self.mqtt_client.ws_set_options(path=MQTT_WS_PATH)
        if MQTT_USE_TLS:
            self.mqtt_client.tls_set()
        self.kafka_producer = None
        self.is_running = False
        self.pump_active = False
        self.tank_level = 85.0
        self.soil_moisture = 42.0

    def set_mode(self, mode):
        with self.lock:
            self.mode = mode
            self.run_id = uuid4().hex
            self.started_at = time.time()
            self.cycles = 0

    def snapshot(self):
        with self.lock:
            return dict(mode=self.mode, run_id=self.run_id, started_at=self.started_at,
                        cycles=self.cycles, connected=self.mqtt_client.is_connected())

    def _load_devices(self):
        if STATIONS_FILE.exists():
            with open(STATIONS_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
        return [
            {"device_code": "SOIL_01", "name": "Cảm biến đất khu A", "metrics": ["soil_moisture", "temperature"]},
            {"device_code": "WEATHER_01", "name": "Trạm thời tiết", "metrics": ["temperature", "humidity"]},
            {"device_code": "PUMP_01", "name": "Bơm tưới khu A", "metrics": ["flow_rate", "power"]},
            {"device_code": "PH_01", "name": "Cảm biến pH bồn", "metrics": ["ph"]},
            {"device_code": "TANK_01", "name": "Bồn nước chính", "metrics": ["level"]},
            {"device_code": "SUN_01", "name": "Cảm biến nắng khu A", "metrics": ["lux"]},
        ]

    def connect_mqtt(self):
        self.mqtt_client.connect_async(MQTT_HOST, MQTT_PORT, keepalive=60)
        self.mqtt_client.loop_start()
        logger.info("Simulator connecting to MQTT broker %s:%d", MQTT_HOST, MQTT_PORT)

    def init_kafka(self):
        if KafkaProducer is None:
            raise RuntimeError("Kafka transport requires kafka-python-ng")
        self.kafka_producer = KafkaProducer(
            bootstrap_servers=KAFKA_BROKERS.split(","),
            value_serializer=lambda v: json.dumps(v).encode("utf-8"),
            key_serializer=lambda k: k.encode("utf-8"),
        )

    def generate_device_reading(self, dev: dict) -> dict:
        now = time.time()
        code = dev["device_code"]
        payload = {
            "device_code": code,
            "device_id": code,
            "station_id": code,
            "name": dev["name"],
            "timestamp": now,
            "event_time": now
        }

        if code == "SOIL_01":
            if self.pump_active:
                self.soil_moisture = min(80.0, self.soil_moisture + 0.8)
            else:
                self.soil_moisture = max(20.0, self.soil_moisture - 0.05 + random.uniform(-0.1, 0.1))
            payload["soil_moisture"] = round(self.soil_moisture, 1)
            payload["temperature"] = round(28.0 + random.uniform(-0.5, 0.5), 1)

        elif code == "WEATHER_01":
            payload["temperature"] = round(30.5 + random.uniform(-1.0, 1.0), 1)
            payload["humidity"] = round(68.0 + random.uniform(-3.0, 3.0), 1)

        elif code == "PUMP_01":
            if self.pump_active:
                payload["flow_rate"] = round(32.5 + random.uniform(-1.5, 1.5), 1)
                payload["power"] = round(850.0 + random.uniform(-20.0, 20.0), 1)
                payload["status"] = "ON"
            else:
                payload["flow_rate"] = 0.0
                payload["power"] = 0.0
                payload["status"] = "OFF"

        elif code == "PH_01":
            payload["ph"] = round(6.5 + random.uniform(-0.15, 0.15), 2)

        elif code == "TANK_01":
            if self.pump_active:
                self.tank_level = max(5.0, self.tank_level - 0.2)
            else:
                self.tank_level = min(100.0, self.tank_level + 0.02)
            payload["level"] = round(self.tank_level, 1)

        elif code == "SUN_01":
            payload["lux"] = round(45000 + random.uniform(-2000, 3000), 0)

        if code == "WEATHER_01":
            payload.update(wind_speed=round(random.uniform(1, 4), 1), rainfall=0.0)
        return payload

    def demo_batch(self):
        # Keep a stable baseline for repeated local experiments. The detector
        # receives measurements and an opaque run ID, never the selected mode.
        wet = self.mode in ("rain", "storm")
        dry = self.mode == "drought"
        self.pump_active = self.mode == "pump_fault" or (self.mode == "normal" and self.cycles % 60 >= 45)
        if self.tank_level < 55:
            self.tank_level = 85
        if self.soil_moisture > 58:
            self.soil_moisture = 42
        for device in self.devices:
            sample = self.generate_device_reading(device)
            code = sample["device_id"]
            sample["simulation_id"] = self.run_id
            if code == "WEATHER_01" and wet:
                wind = random.uniform(21, 29) if self.mode == "storm" else random.uniform(3, 6)
                sample.update(wind_speed=round(wind, 1), rainfall=round(random.uniform(42, 65), 1),
                              humidity=round(random.uniform(92, 99), 1), temperature=24.5)
            elif code == "WEATHER_01" and dry:
                sample.update(temperature=39.5, humidity=32.0)
            elif code == "SOIL_01" and (dry or wet):
                sample["soil_moisture"] = round(random.uniform(14, 19) if dry else random.uniform(78, 85), 1)
            elif code == "SUN_01" and (dry or wet):
                sample["lux"] = 82000 if dry else 2200
            elif code == "PUMP_01" and self.mode == "pump_fault":
                sample["flow_rate"] = 0.0
            yield sample

    def run_loop(self, interval_sec: float = 2.0):
        self.is_running = True
        if SIMULATOR_TRANSPORT == "mqtt":
            self.connect_mqtt()
        elif SIMULATOR_TRANSPORT == "kafka":
            self.init_kafka()
        else:
            raise ValueError("SIMULATOR_TRANSPORT must be mqtt or kafka")
        logger.info(f"🌾 Starting Smart Agriculture simulation for {len(self.devices)} devices (Interval: {interval_sec}s)...")

        if os.getenv("DEMO_CONTROLS") == "1" and SIMULATOR_TRANSPORT == "mqtt" and MQTT_HOST == "mosquitto":
            serve_controls(self)
            while self.is_running:
                with self.lock:
                    if self.mode != "paused" and self.mqtt_client.is_connected():
                        for reading in self.demo_batch():
                            topic = f"{MQTT_BASE_TOPIC}/{reading['device_id']}" if MQTT_TOPIC.endswith("/+") else MQTT_BASE_TOPIC
                            self.mqtt_client.publish(topic, json.dumps(reading, ensure_ascii=False))
                        self.cycles += 1
                time.sleep(interval_sec)
            return

        iteration = 0
        while self.is_running:
            iteration += 1
            if iteration % 30 == 0:
                self.pump_active = not self.pump_active
                logger.info(f"⚙️ [SIMULATOR EVENT] Pump state changed: {'ON' if self.pump_active else 'OFF'}")

            for dev in self.devices:
                reading = self.generate_device_reading(dev)
                if self.kafka_producer:
                    self.kafka_producer.send(TOPIC_RAW, key=reading["device_id"], value=reading)
                elif self.mqtt_client.is_connected():
                    topic = f"{MQTT_BASE_TOPIC}/{reading['device_id']}" if MQTT_TOPIC.endswith("/+") else MQTT_BASE_TOPIC
                    self.mqtt_client.publish(topic, json.dumps(reading, ensure_ascii=False))

            time.sleep(interval_sec)

if __name__ == "__main__":
    sim = SmartAgriSimulator()
    sim.run_loop(interval_sec=2.0)
