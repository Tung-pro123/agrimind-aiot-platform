import os

class Config:
    REDIS_HOST = os.getenv('REDIS_HOST', 'localhost')
    REDIS_PORT = int(os.getenv('REDIS_PORT', 6379))
    REDIS_DB = int(os.getenv('REDIS_DB', 0))

    # Redpanda/Kafka Configs
    REDPANDA_BROKERS = os.getenv('REDPANDA_BROKERS', 'localhost:9092')
    
    # Topics
    INPUT_TOPIC = os.getenv('INPUT_TOPIC', 'topic_p')
    OUTPUT_TOPIC = os.getenv('OUTPUT_TOPIC', 'ai.output.topic')
    TOPIC_FORECASTS = os.getenv('TOPIC_FORECASTS', 'topic_forecasts')
    TOPIC_ALERTS = os.getenv('TOPIC_ALERTS', 'topic_alerts')
    CONFIG_TOPIC = os.getenv('CONFIG_TOPIC', 'ai.config.topic')

    # MQTT Configs
    MQTT_BROKER_HOST = os.getenv('MQTT_BROKER_HOST', 'localhost')
    MQTT_BROKER_PORT = int(os.getenv('MQTT_BROKER_PORT', 1883))
    MQTT_TOPIC_INPUT = os.getenv('MQTT_TOPIC_INPUT', 'fuzzy/input')
    MQTT_TRANSPORT = os.getenv('MQTT_TRANSPORT', 'tcp')
    MQTT_WS_PATH = os.getenv('MQTT_WS_PATH', '/mqtt')
    MQTT_USE_TLS = os.getenv('MQTT_USE_TLS', 'false').lower() in ('true', '1', 'yes')
    MQTT_USERNAME = os.getenv('MQTT_USERNAME', '')
    MQTT_PASSWORD = os.getenv('MQTT_PASSWORD', '')
