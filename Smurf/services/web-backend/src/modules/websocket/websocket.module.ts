import { Module } from '@nestjs/common';
import { EventsGateway } from './events.gateway';
import { Sessions } from '../../session';

@Module({
  providers: [EventsGateway, Sessions],
  exports: [EventsGateway, Sessions],
})
export class WebsocketModule {}
