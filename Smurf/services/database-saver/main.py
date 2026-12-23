import json
import logging
import os
import time

from kafka import KafkaConsumer
from kafka.structs import OffsetAndMetadata, TopicPartition

from db import DatabaseManager

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] (Database-Saver) %(message)s")
logger = logging.getLogger("db_saver")

KAFKA_BROKERS = os.getenv("KAFKA_BOOTSTRAP_SERVERS", "localhost:9092")
TOPIC_RAW = os.getenv("TOPIC_RAW", "topic_raw")
TOPIC_P = os.getenv("TOPIC_P", "topic_p")
TOPIC_H = os.getenv("TOPIC_H", "topic_h")
TOPIC_FORECASTS = os.getenv("TOPIC_FORECASTS", "topic_forecasts")
TOPIC_IRRIGATION_PLANS = os.getenv("TOPIC_IRRIGATION_PLANS", "topic_irrigation_plans")
TOPIC_INSPECTION_TASKS = os.getenv("TOPIC_INSPECTION_TASKS", "topic_inspection_tasks")
TOPIC_AGENT_LOGS = os.getenv("TOPIC_AGENT_LOGS", "topic_agent_logs")
TOPIC_AGENT_EVENTS = os.getenv("TOPIC_AGENT_EVENTS", "topic_agent_events")
TOPIC_AGENT_PLANS = os.getenv("TOPIC_AGENT_PLANS", os.getenv("TOPIC_PLANS", "topic_plans"))
TOPIC_AGENT_TASKS = os.getenv("TOPIC_AGENT_TASKS", os.getenv("TOPIC_TASKS", "topic_tasks"))
TOPICS = list(dict.fromkeys([
    TOPIC_RAW, TOPIC_P, TOPIC_H, TOPIC_FORECASTS, TOPIC_IRRIGATION_PLANS,
    TOPIC_INSPECTION_TASKS, TOPIC_AGENT_LOGS, TOPIC_AGENT_EVENTS, TOPIC_AGENT_PLANS, TOPIC_AGENT_TASKS,
]))


class DatabaseSaverService:
    def __init__(self, db=None):
        self.db = db if db is not None else DatabaseManager()

    def init_kafka(self):
        for attempt in range(20):
            try:
                return KafkaConsumer(
                    *TOPICS,
                    bootstrap_servers=[broker.strip() for broker in KAFKA_BROKERS.split(",") if broker.strip()],
                    group_id=os.getenv("KAFKA_DB_GROUP_ID", "smurf-db-saver-group"),
                    auto_offset_reset="earliest",
                    enable_auto_commit=False,
                )
            except Exception:
                if attempt == 19:
                    raise
                logger.warning("Waiting for Kafka, attempt %d/20", attempt + 1)
                time.sleep(2)

    def save_record(self, topic, payload):
        dev_id = payload.get("device_id") or payload.get("device_code") or payload.get("station_id") or "DEV_UNKNOWN"
        if topic == TOPIC_RAW:
            self.db.save_raw(dev_id, payload, topic)
        elif topic in (TOPIC_P, TOPIC_H):
            self.db.save_aggregated(dev_id, payload, topic)
        elif topic in (TOPIC_IRRIGATION_PLANS, TOPIC_AGENT_PLANS):
            if payload.get("action") in ("APPROVE_PLAN", "REJECT_PLAN"):
                status = "APPROVED" if payload["action"] == "APPROVE_PLAN" else "REJECTED"
                self.db.update_irrigation_plan_status(payload.get("plan_id"), status)
            else:
                self.db.save_irrigation_plan(payload)
        elif topic in (TOPIC_INSPECTION_TASKS, TOPIC_AGENT_TASKS):
            if payload.get("action") == "VERIFY_INSPECTION":
                self.db.verify_inspection_task(payload.get("task_id"))
            else:
                self.db.save_inspection_task(payload)
        elif topic in (TOPIC_AGENT_LOGS, TOPIC_AGENT_EVENTS):
            self.db.save_agent_log(
                session_id=payload.get("session_id") or "DEFAULT_SESSION",
                agent_name=payload.get("agent_name") or payload.get("agent") or "UnknownAgent",
                action_type=payload.get("action_type") or payload.get("phase") or "REASONING",
                output_response=payload.get("output_response") or payload.get("detail_vi") or "",
                input_prompt=payload.get("input_prompt") or "",
                evidence_data=payload.get("evidence_data") or payload,
            )
        elif topic == TOPIC_FORECASTS:
            self.db.save_forecast(dev_id, payload)

    def handle_message(self, message):
        try:
            payload = json.loads(message.value)
            if not isinstance(payload, dict):
                raise ValueError("Expected a JSON object")
        except (ValueError, TypeError, UnicodeError):
            logger.warning("Skipping invalid JSON on %s partition %s offset %s",
                           message.topic, message.partition, message.offset)
            return

        self.db.persist_message(
            message.topic, message.partition, message.offset,
            lambda: self.save_record(message.topic, payload),
        )

    def run(self):
        consumer = self.init_kafka()
        logger.info("Subscribed to %s", ", ".join(TOPICS))
        try:
            for message in consumer:
                self.handle_message(message)
                partition = TopicPartition(message.topic, message.partition)
                consumer.commit({partition: OffsetAndMetadata(message.offset + 1, "")})
        except KeyboardInterrupt:
            logger.info("Database Saver stopped.")
        finally:
            consumer.close()


if __name__ == "__main__":
    if os.getenv("MULTI_TENANT_MODE", "").strip().lower() in ("true", "1", "yes"):
        from saver_v2 import run_v2
        run_v2()
    else:
        DatabaseSaverService().run()
