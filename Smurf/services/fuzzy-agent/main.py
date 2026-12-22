from src import create_app
from src.services.mqtt_service import mqtt_service

from src.services.message_broker import broker

app = create_app()


def create_worker_app():
    mqtt_service.start()
    broker.start_consumer_thread()
    return app


if __name__ == '__main__':
    create_worker_app().run(host='0.0.0.0', port=5000)
