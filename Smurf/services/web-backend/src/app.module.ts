import { Module } from '@nestjs/common';
import { DbModule } from './modules/db/db.module';
import { KafkaModule } from './modules/kafka/kafka.module';
import { WebsocketModule } from './modules/websocket/websocket.module';
import { TelemetryModule } from './modules/telemetry/telemetry.module';
import { PlansModule } from './modules/plans/plans.module';
import { TasksModule } from './modules/tasks/tasks.module';
import { AgentlogModule } from './modules/agentlog/agentlog.module';
import { RequestsModule } from './modules/requests/requests.module';
import { AgentSessionsModule } from './modules/agent-sessions/agent-sessions.module';
import { ForumModule } from './modules/forum/forum.module';
import { RagModule } from './modules/rag/rag.module';
import { IotModule } from './modules/iot/iot.module';
import { PgModule } from './modules/pg/pg.module';
import { V2Module } from './modules/v2/v2.module';

import { AppController } from './app.controller';
import { AdminUsersController, AuthController } from './session';
import { CropController } from './crops';

@Module({
  imports: [
    DbModule,
    KafkaModule,
    WebsocketModule,
    TelemetryModule,
    PlansModule,
    TasksModule,
    AgentlogModule,
    RequestsModule,
    AgentSessionsModule,
    ForumModule,
    RagModule,
    IotModule,
    PgModule,
    V2Module,
  ],
  controllers: [AppController, AuthController, AdminUsersController, CropController],
})
export class AppModule {}
