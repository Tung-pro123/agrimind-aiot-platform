import logging
import os
import threading
import time

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] (Main-Launcher) %(message)s")
logger = logging.getLogger("main_launcher")


def run_v1():
    from src.mqtt_bridge import UniversalMQTTKafkaBridge
    from src.processor import StreamProcessingEngine

    t1 = threading.Thread(target=lambda: UniversalMQTTKafkaBridge().start(), daemon=True)
    t2 = threading.Thread(target=lambda: StreamProcessingEngine().run(), daemon=True)
    t1.start()
    t2.start()
    while t1.is_alive() and t2.is_alive():
        time.sleep(1)
    raise SystemExit("Ingestion bridge or stream processor stopped")


def run_v2():
    from src.mqtt_bridge_v2 import MqttBridgeV2
    from src.v2_engine import run_stream_engine_v2

    logger.info("🚀 Launching Multi-Tenant Stream Engine v2 + MQTT TLS Bridge v2...")
    t1 = threading.Thread(target=lambda: MqttBridgeV2().start(), daemon=True)
    t2 = threading.Thread(target=run_stream_engine_v2, daemon=True)
    t1.start()
    t2.start()
    while t1.is_alive() and t2.is_alive():
        time.sleep(1)
    raise SystemExit("Stream Engine v2 or MQTT Bridge v2 stopped")


if __name__ == "__main__":
    if os.getenv("MULTI_TENANT_MODE", "").strip().lower() in ("true", "1", "yes"):
        run_v2()
    else:
        run_v1()
