"""AgriMind Multi-Tenant MQTT TLS Bridge v2 (PR06).
- Connects to Mosquitto v2 over TLS (port 8883) with dedicated service credentials
- Subscribes ONLY to `agrimind/v2/devices/+/telemetry` (QoS 1)
- Extracts authoritative `device_uuid` strictly from the ACL-protected topic path
- Forwards to NestJS `/api/v2/internal/mqtt-ingest` with `X-Internal-Service-Token`
- Publishes application-level ACK to `agrimind/v2/devices/{device_uuid}/ack` ONLY after durable PG confirmation!
"""
from __future__ import annotations

import json
import logging
import os
import re
import ssl
import time
from uuid import uuid4

import paho.mqtt.client as mqtt
import requests

logger = logging.getLogger("mqtt_bridge_v2")

TOPIC_RE = re.compile(r"^agrimind/v2/devices/([0-9a-fA-F-]{36})/telemetry$")


class MqttBridgeV2:
    def __init__(self):
        self.host = os.getenv("MQTT_BROKER_HOST", "mosquitto-v2")
        self.port = int(os.getenv("MQTT_BROKER_PORT", "8883"))
        self.use_tls = os.getenv("MQTT_USE_TLS", "true").lower() in ("true", "1", "yes")
        self.ca_cert = os.getenv("MQTT_CA_CERT", "/mosquitto-certs/ca.crt")
        self.username = os.getenv("MQTT_USERNAME", "agrimind_bridge")
        self.password = os.getenv("MQTT_PASSWORD", "agrimind_v2_bridge_dev")
        self.topic_filter = os.getenv("MQTT_V2_TOPIC_FILTER", "agrimind/v2/devices/+/telemetry")
        self.ingest_url = os.getenv("INTERNAL_INGEST_URL", "http://web-backend-v2:8000/api/v2/internal/mqtt-ingest")
        self.service_token = os.getenv("INTERNAL_SERVICE_TOKEN", "agrimind_v2_internal_test_token")
        self.session = requests.Session()
        self.client: mqtt.Client | None = None

    def _publish_ack(self, client: mqtt.Client, device_uuid: str, ack_body: dict):
        ack_topic = f"agrimind/v2/devices/{device_uuid}/ack"
        client.publish(ack_topic, json.dumps(ack_body), qos=1, retain=False)

    def on_connect(self, client, userdata, flags, rc, properties=None):
        if rc == 0:
            client.subscribe(self.topic_filter, qos=1)
            logger.info("✓ MqttBridgeV2 connected TLS %s:%d and subscribed to %s", self.host, self.port, self.topic_filter)
        else:
            logger.warning("MqttBridgeV2 connect failed rc=%s", rc)

    def on_message(self, client, userdata, msg):
        match = TOPIC_RE.match(msg.topic or "")
        if not match:
            return
        device_uuid = match.group(1).lower()
        try:
            payload = json.loads(msg.payload.decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("Payload must be JSON object")
        except Exception:  # noqa: BLE001
            self._publish_ack(client, device_uuid, {"status": "ERROR", "code": 400, "reason": "INVALID_JSON"})
            return

        try:
            resp = self.session.post(
                self.ingest_url,
                headers={
                    "Content-Type": "application/json",
                    "X-Internal-Service-Token": self.service_token,
                },
                json={"device_uuid": device_uuid, "payload": payload},
                timeout=8,
            )
            body = resp.json() if resp.content else {}
            if resp.status_code in (200, 202):
                self._publish_ack(
                    client,
                    device_uuid,
                    {
                        "status": body.get("status", "ACCEPTED"),
                        "code": resp.status_code,
                        "retryable": False,
                        "duplicate": bool(body.get("duplicate")),
                        "boot_id": payload.get("boot_id"),
                        "seq": payload.get("seq"),
                        "receipt_id": body.get("receipt_id"),
                        "event_id": body.get("event_id"),
                    },
                )
            elif resp.status_code == 409:
                self._publish_ack(
                    client,
                    device_uuid,
                    {
                        "status": "CONFLICT",
                        "code": 409,
                        "retryable": False,
                        "boot_id": payload.get("boot_id"),
                        "seq": payload.get("seq"),
                        "reason": body.get("message", "SEQ_CONFLICT"),
                    },
                )
            elif resp.status_code == 429 or resp.status_code >= 500:
                retry_after = int(resp.headers.get("Retry-After", "2") or "2")
                self._publish_ack(
                    client,
                    device_uuid,
                    {
                        "status": "RETRY_LATER",
                        "code": resp.status_code,
                        "retryable": True,
                        "retry_after_sec": retry_after,
                        "boot_id": payload.get("boot_id"),
                        "seq": payload.get("seq"),
                        "reason": body.get("message", "TRANSIENT_ERROR"),
                    },
                )
            else:
                self._publish_ack(
                    client,
                    device_uuid,
                    {
                        "status": "REJECTED",
                        "code": resp.status_code,
                        "retryable": False,
                        "boot_id": payload.get("boot_id"),
                        "seq": payload.get("seq"),
                        "reason": body.get("message", "REJECTED"),
                    },
                )
        except Exception as exc:  # noqa: BLE001
            logger.warning("MqttBridgeV2 forward failed for %s: %s", device_uuid, exc)
            # Do NOT send success ACK when backend unavailable — device keeps sample and retries!

    def start(self):
        client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"agrimind-bridge-v2-{uuid4().hex[:8]}")
        self.client = client
        if self.username:
            client.username_pw_set(self.username, self.password)
        if self.use_tls:
            client.tls_set(ca_certs=self.ca_cert if os.path.exists(self.ca_cert) else None, cert_reqs=ssl.CERT_REQUIRED)
        client.on_connect = self.on_connect
        client.on_message = self.on_message

        while True:
            try:
                client.connect(self.host, self.port, keepalive=60)
                client.loop_forever()
            except Exception as exc:  # noqa: BLE001
                logger.warning("MqttBridgeV2 disconnected (%s); retrying in 3s...", exc)
                time.sleep(3)
