import { Module } from '@nestjs/common';
import { KafkaModule } from '../kafka/kafka.module';
import { WebsocketModule } from '../websocket/websocket.module';
import { PgModule } from '../pg/pg.module';
import { IngestV2Service } from './ingest-v2.service';
import { OutboxRelayService } from './outbox-relay.service';
import { MqttAclService } from './mqtt-acl.service';
import { V2Controller } from './v2.controller';

@Module({
  imports: [PgModule, KafkaModule, WebsocketModule],
  controllers: [V2Controller],
  providers: [IngestV2Service, OutboxRelayService, MqttAclService],
  exports: [IngestV2Service, OutboxRelayService, MqttAclService],
})
export class V2Module {}
