import { Module } from '@nestjs/common';
import { KafkaModule } from '../kafka/kafka.module';
import { WebsocketModule } from '../websocket/websocket.module';
import { IotController } from './iot.controller';
import { IotService } from './iot.service';

@Module({
  imports: [KafkaModule, WebsocketModule],
  controllers: [IotController],
  providers: [IotService],
  exports: [IotService],
})
export class IotModule {}
