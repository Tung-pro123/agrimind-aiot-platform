"""Helper for T05/T06 MQTT over TLS publishing, ACL negative test, and /ack verification."""
import json
import ssl
import sys
import threading
import time
import paho.mqtt.client as mqtt


def main():
    cfg = json.loads(sys.stdin.read())
    host = cfg["host"]
    port = int(cfg["port"])
    ca_cert = cfg["ca_cert"]
    username = cfg["username"]
    password = cfg["password"]
    device_uuid = cfg["device_uuid"]
    forbidden_uuid = cfg.get("forbidden_uuid")
    messages = cfg["messages"]

    telem_topic = f"agrimind/v2/devices/{device_uuid}/telemetry"
    ack_topic = f"agrimind/v2/devices/{device_uuid}/ack"

    acks = []
    connected = threading.Event()
    connect_rc = {"rc": None}

    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"test-tls-{device_uuid[:10]}")
    client.username_pw_set(username, password)
    client.tls_set(ca_certs=ca_cert, cert_reqs=ssl.CERT_REQUIRED)

    def on_connect(c, _u, _f, rc, _p=None):
        connect_rc["rc"] = rc
        if rc == 0:
            c.subscribe(ack_topic, qos=1)
        connected.set()

    def on_message(_c, _u, msg):
        try:
            acks.append(json.loads(msg.payload.decode("utf-8")))
        except Exception:
            pass

    client.on_connect = on_connect
    client.on_message = on_message
    client.connect(host, port, keepalive=30)
    client.loop_start()

    if not connected.wait(timeout=8) or connect_rc["rc"] != 0:
        client.loop_stop()
        print(json.dumps({"ok": False, "error": f"connect_failed rc={connect_rc['rc']}"}))
        sys.exit(1)

    time.sleep(0.3)

    # T05 ACL check: attempt publishing to another tenant's device topic (broker must drop/not deliver)
    if forbidden_uuid:
        forbidden_topic = f"agrimind/v2/devices/{forbidden_uuid}/telemetry"
        client.publish(forbidden_topic, json.dumps({
            "boot_id": "acl-probe",
            "seq": 999,
            "measured_at": messages[0]["measured_at"],
            "metrics": {"moisture": 99.0},
        }), qos=1)
        time.sleep(0.4)

    interval_sec = float(cfg.get("interval_sec", 0.05))
    next_tick = time.monotonic()
    for m in messages:
        info = client.publish(telem_topic, json.dumps(m), qos=1, retain=False)
        info.wait_for_publish(timeout=5)
        if interval_sec > 0:
            next_tick += interval_sec
            sleep_for = next_tick - time.monotonic()
            if sleep_for > 0:
                time.sleep(sleep_for)

    # Wait up to 10s for application-level ACKs from MqttBridgeV2
    deadline = time.time() + 10.0
    while len(acks) < len(messages) and time.time() < deadline:
        time.sleep(0.1)

    client.loop_stop()
    client.disconnect()
    print(json.dumps({"ok": True, "sent": len(messages), "acks_received": len(acks), "acks": acks}))


if __name__ == "__main__":
    main()
