import { Module } from '@nestjs/common';
import { TelemetryController } from './telemetry.controller';
import { KafkaModule } from '../kafka/kafka.module';
import { WebsocketModule } from '../websocket/websocket.module';
import { IotModule } from '../iot/iot.module';

@Module({
  imports: [KafkaModule, WebsocketModule, IotModule],
  controllers: [TelemetryController],
})
export class TelemetryModule {}
