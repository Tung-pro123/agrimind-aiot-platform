import { Module } from '@nestjs/common';
import { ForumModule } from '../forum/forum.module';
import { WebsocketModule } from '../websocket/websocket.module';
import { RagController } from './rag.controller';

@Module({
  imports: [ForumModule, WebsocketModule],
  controllers: [RagController],
})
export class RagModule {}
