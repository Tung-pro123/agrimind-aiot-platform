import { Injectable, OnModuleInit, OnModuleDestroy, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Kafka, Consumer, Producer, EachMessagePayload, Partitioners } from 'kafkajs';
import { EventsGateway } from '../websocket/events.gateway';
import { isMultiTenantEnabled } from '../pg/pg.service';

@Injectable()
export class KafkaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KafkaService.name);
  private kafka: Kafka;
  private consumer: Consumer;
  private producer: Producer;
  private consumerReady = false;
  private producerReady = false;
  private stopping = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private connectionAttempt?: Promise<void>;

  private latestTelemetry: Map<string, any> = new Map();
  private latestForecasts: Map<string, any> = new Map();
  private latestPlans: Map<string, any> = new Map();
  private latestTasks: Map<string, any> = new Map();
  private slidingWindows = new Map<string, any>();
  private hourlyWindows = new Map<string, any>();
  private alerts: any[] = [];
  private irrigationPlans: any[] = [];
  private inspectionTasks: any[] = [];
  private agentLogs: any[] = [];
  private agentEvents: any[] = [];

  private topicRaw: string;
  private topicP: string;
  private topicH: string;
  private topicAlerts: string;
  private topicForecasts: string;
  private topicPlans: string;
  private topicTasks: string;
  private topicAgentLogs: string;
  private topicRequests: string;
  // agent-core Multi-Agent topics
  private topicAgentEvents: string;
  private topicAgentPlans: string;
  private topicAgentTasks: string;
  private topicNotifications: string;
  private topicVerifications: string;
  // Multi-tenant v2 topics
  private topicRawV2: string;
  private topicZoneV2: string;
  private topicWindowsV2: string;
  private topicAlertsV2: string;
  private topicAiResultsV2: string;

  constructor(private readonly eventsGateway: EventsGateway) {
    const brokers = (process.env.KAFKA_BOOTSTRAP_SERVERS || 'localhost:9092').split(',')
      .map(broker => broker.trim()).filter(Boolean);
    this.kafka = new Kafka({
      clientId: 'smurf-web-backend',
      brokers,
      connectionTimeout: 1500,
      retry: { retries: 2 },
    });
    this.consumer = this.kafka.consumer({
      groupId: process.env.KAFKA_WEB_GROUP_ID || 'smurf-backend-group',
    });
    this.producer = this.kafka.producer({ createPartitioner: Partitioners.DefaultPartitioner });
    this.consumer.on(this.consumer.events.GROUP_JOIN, () => { this.consumerReady = true; });
    this.consumer.on(this.consumer.events.CRASH, ({ payload }) => {
      this.consumerReady = false;
      if (!payload.restart) this.scheduleRetry();
    });

    this.topicRaw = process.env.TOPIC_RAW || 'topic_raw';
    this.topicP = process.env.TOPIC_P || 'topic_p';
    this.topicH = process.env.TOPIC_H || 'topic_h';
    this.topicAlerts = process.env.TOPIC_ALERTS || 'topic_alerts';
    this.topicForecasts = process.env.TOPIC_FORECASTS || 'topic_forecasts';
    this.topicPlans = process.env.TOPIC_IRRIGATION_PLANS || 'topic_irrigation_plans';
    this.topicTasks = process.env.TOPIC_INSPECTION_TASKS || 'topic_inspection_tasks';
    this.topicAgentLogs = process.env.TOPIC_AGENT_LOGS || 'topic_agent_logs';
    this.topicRequests = process.env.TOPIC_REQUESTS || 'topic_requests';
    // agent-core Multi-Agent topics (different names from ai-agent legacy topics)
    this.topicAgentEvents = process.env.TOPIC_AGENT_EVENTS || 'topic_agent_events';
    this.topicAgentPlans = process.env.TOPIC_AGENT_PLANS || 'topic_plans';
    this.topicAgentTasks = process.env.TOPIC_AGENT_TASKS || 'topic_tasks';
    this.topicNotifications = process.env.TOPIC_NOTIFICATIONS || 'topic_notifications';
    this.topicVerifications = process.env.TOPIC_VERIFICATIONS || 'topic_verifications';
    this.topicRawV2 = process.env.TOPIC_RAW_V2 || 'telemetry.raw.v2';
    this.topicZoneV2 = process.env.TOPIC_ZONE_V2 || 'telemetry.zone.v2';
    this.topicWindowsV2 = process.env.TOPIC_WINDOWS_V2 || 'telemetry.windows.v2';
    this.topicAlertsV2 = process.env.TOPIC_ALERTS_V2 || 'alerts.v2';
    this.topicAiResultsV2 = process.env.TOPIC_AI_RESULTS_V2 || 'ai.results.v2';
  }

  onModuleInit() {
    this.connect();
  }

  private connect() {
    if (this.stopping || this.connectionAttempt) return;
    this.connectionAttempt = this.connectKafka().finally(() => { this.connectionAttempt = undefined; });
  }

  private scheduleRetry() {
    if (this.stopping || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.connect();
    }, 3000);
    this.retryTimer.unref();
  }

  public getConnectionStatus() {
    return { consumer: this.consumerReady, producer: this.producerReady };
  }

  private async connectKafka() {
    try {
      await this.producer.connect();
      this.producerReady = true;
      this.logger.log('✓ Kafka Producer connected');

      await this.consumer.connect();
      this.logger.log('✓ Kafka Consumer connected to Redpanda Kafka');

      const topics = isMultiTenantEnabled()
        ? [
            this.topicRawV2,
            this.topicZoneV2,
            this.topicWindowsV2,
            this.topicAlertsV2,
            this.topicAiResultsV2,
          ]
        : [
            this.topicRaw,
            this.topicP,
            this.topicH,
            this.topicAlerts,
            this.topicForecasts,
            this.topicPlans,
            this.topicTasks,
            this.topicAgentLogs,
            // agent-core Multi-Agent topics
            this.topicAgentEvents,
            this.topicAgentPlans,
            this.topicAgentTasks,
            this.topicNotifications,
            this.topicVerifications,
          ];

      await this.consumer.subscribe({
        topics: [...new Set(topics)],
        fromBeginning: false,
      });

      this.logger.log(`📌 Subscribed to Kafka Topics: ${topics.join(', ')}`);

      await this.consumer.run({
        eachMessage: async ({ topic, message }: EachMessagePayload) => {
          if (!message.value) return;
          try {
            const payload = JSON.parse(message.value.toString());
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;

            // Multi-tenant v2 strict tenant routing (drops any event missing tenant_id)
            if (isMultiTenantEnabled()) {
              const tenantId = typeof payload.tenant_id === 'string' ? payload.tenant_id.trim() : '';
              if (!tenantId) {
                this.logger.warn(`Dropping unscoped v2 event on topic ${topic}`);
                return;
              }
              const scope = {
                zoneId: typeof payload.zone_id === 'string' ? payload.zone_id : null,
                deviceId: typeof payload.device_id === 'string' ? payload.device_id : null,
                source: typeof payload.source === 'string' ? payload.source : 'live',
              };
              if (topic === this.topicRawV2) {
                this.eventsGateway.emitToTenant(tenantId, 'TELEMETRY_V2', payload, scope);
              } else if (topic === this.topicZoneV2) {
                this.eventsGateway.emitToTenant(tenantId, 'ZONE_TELEMETRY_V2', payload, scope);
              } else if (topic === this.topicWindowsV2) {
                this.eventsGateway.emitToTenant(tenantId, 'WINDOW_V2', payload, scope);
              } else if (topic === this.topicAlertsV2) {
                this.eventsGateway.emitToTenant(tenantId, 'ALERT_V2', payload, scope);
              } else if (topic === this.topicAiResultsV2) {
                this.eventsGateway.emitToTenant(tenantId, 'AI_RESULT_V2', payload, scope);
              }
              return;
            }

            const devId = payload.device_id || payload.device_code || payload.station_id || 'UNKNOWN';

            if (topic === this.topicRaw) {
              payload.device_id = devId;
              this.latestTelemetry.set(devId, payload);
              this.eventsGateway.broadcast('TELEMETRY_RAW', payload);
            } else if (topic === this.topicP) {
              payload.device_id = devId;
              this.slidingWindows.set(JSON.stringify([devId, payload.window_type]), payload);
              this.eventsGateway.broadcast('WINDOW_MINUTE', payload);
            } else if (topic === this.topicH) {
              payload.device_id = devId;
              this.hourlyWindows.set(devId, payload);
              this.eventsGateway.broadcast('WINDOW_HOURLY', payload);
            } else if (topic === this.topicAlerts) {
              this.alerts.unshift({ ...payload, ack: false });
              if (this.alerts.length > 50) this.alerts.pop();
              this.eventsGateway.broadcast('ALERT_EVENT', payload);
            } else if (topic === this.topicForecasts) {
              this.latestForecasts.set(devId, { ...payload, device_id: devId });
              this.eventsGateway.broadcast('AI_FORECAST', payload);
            } else if (topic === this.topicPlans) {
              if (payload.action === 'APPROVE_PLAN' || payload.action === 'REJECT_PLAN') {
                this.eventsGateway.broadcast('PLAN_STATUS_CHANGED', payload);
                return;
              }
              const planId = payload.plan_id;
              if (!planId) return;
              this.latestPlans.set(planId, payload);
              const existingPlanIdx = this.irrigationPlans.findIndex(p => p.plan_id === planId);
              if (existingPlanIdx >= 0) {
                this.irrigationPlans[existingPlanIdx] = payload;
              } else {
                this.irrigationPlans.unshift(payload);
              }
              this.eventsGateway.broadcast('IRRIGATION_PLAN', payload);
            } else if (topic === this.topicTasks) {
              if (payload.action === 'VERIFY_INSPECTION') {
                this.eventsGateway.broadcast('TASK_STATUS_CHANGED', payload);
                return;
              }
              const taskId = payload.task_id;
              if (!taskId) return;
              this.latestTasks.set(taskId, payload);
              const existingTaskIdx = this.inspectionTasks.findIndex(t => t.task_id === taskId);
              if (existingTaskIdx >= 0) {
                this.inspectionTasks[existingTaskIdx] = payload;
              } else {
                this.inspectionTasks.unshift(payload);
              }
              this.eventsGateway.broadcast('INSPECTION_TASK', payload);
            } else if (topic === this.topicAgentLogs) {
              this.agentLogs.unshift(payload);
              if (this.agentLogs.length > 100) this.agentLogs.pop();
              this.eventsGateway.broadcast('AGENT_LOG', payload);
            } else if (topic === this.topicAgentEvents) {
              // agent-core Multi-Agent real-time trace events
              this.agentEvents.unshift(payload);
              if (this.agentEvents.length > 200) this.agentEvents.pop();
              this.eventsGateway.broadcast('AGENT_EVENT', payload);
            } else if (topic === this.topicAgentPlans) {
              // agent-core plans (topic_plans) — adapt to existing IRRIGATION_PLAN format
              const planId = payload.schedule_id || payload.plan_id;
              if (!planId) return;
              const adaptedPlan = {
                ...payload,
                plan_id: planId,
                area_id: payload.zone || 'ZONE_A',
                status: String(payload.status || 'PENDING_APPROVAL').toUpperCase(),
                water_amount_liters: payload.target_volume_liters ?? 0,
                suggested_time: payload.start_time_iso,
                reasoning_summary: payload.reason_vi || 'Agent-core multi-agent recommendation',
                created_at: Date.now() / 1000,
                session_id: payload.session_id,
                confidence: payload.confidence,
                evidence_refs: payload.evidence_refs || [],
              };
              this.latestPlans.set(planId, adaptedPlan);
              const existingIdx = this.irrigationPlans.findIndex(p => p.plan_id === planId);
              if (existingIdx >= 0) {
                this.irrigationPlans[existingIdx] = adaptedPlan;
              } else {
                this.irrigationPlans.unshift(adaptedPlan);
              }
              this.eventsGateway.broadcast('IRRIGATION_PLAN', adaptedPlan);
            } else if (topic === this.topicAgentTasks) {
              // agent-core tasks (topic_tasks) — adapt to existing INSPECTION_TASK format
              const taskId = payload.ticket_id || payload.task_id;
              if (!taskId) return;
              const adaptedTask = {
                ...payload,
                task_id: taskId,
                device_id: payload.device_id || 'Global',
                description: payload.description || payload.description_vi || 'Agent-core inspection task',
                assigned_to: payload.assigned_to || payload.assignee_name || 'Field Engineer',
                status: payload.status || 'OPEN',
                priority: payload.priority || 'MEDIUM',
                severity: payload.severity || payload.priority || 'WARNING',
                session_id: payload.session_id,
                created_at: Date.now() / 1000,
              };
              this.latestTasks.set(taskId, adaptedTask);
              const existingTaskIdx = this.inspectionTasks.findIndex(t => t.task_id === taskId);
              if (existingTaskIdx >= 0) {
                this.inspectionTasks[existingTaskIdx] = adaptedTask;
              } else {
                this.inspectionTasks.unshift(adaptedTask);
              }
              this.eventsGateway.broadcast('INSPECTION_TASK', adaptedTask);
            } else if (topic === this.topicNotifications) {
              // agent-core notifications
              this.alerts.unshift({ ...payload, ack: false, source: 'agent-core' });
              if (this.alerts.length > 50) this.alerts.pop();
              this.eventsGateway.broadcast('AGENT_NOTIFICATION', payload);
            } else if (topic === this.topicVerifications) {
              // agent-core verification results
              this.eventsGateway.broadcast('AGENT_VERIFICATION', payload);
            }
          } catch (err: any) {
            this.logger.error(`Error parsing message on topic ${topic}: ${err?.message}`);
          }
        },
      });
    } catch (err: any) {
      this.consumerReady = false;
      this.producerReady = false;
      await Promise.allSettled([this.consumer.disconnect(), this.producer.disconnect()]);
      this.logger.warn('Kafka is unavailable; retrying connection');
      this.scheduleRetry();
    }
  }

  async onModuleDestroy() {
    this.stopping = true;
    clearTimeout(this.retryTimer);
    await this.connectionAttempt;
    try {
      await this.consumer.disconnect();
      await this.producer.disconnect();
    } catch (e: any) {
      this.logger.warn(`Error disconnecting Kafka: ${e?.message}`);
    }
  }

  public getLatestTelemetryMap(): Map<string, any> {
    return this.latestTelemetry;
  }

  public recordLiveTelemetry(devId: string, payload: Record<string, any>) {
    const normalized = { ...payload, device_id: devId };
    this.latestTelemetry.set(devId, normalized);
    this.eventsGateway.broadcast('TELEMETRY_RAW', normalized);
  }

  public getLatestForecastsMap(): Map<string, any> {
    return this.latestForecasts;
  }

  public getLatestPlansMap(): Map<string, any> {
    return this.latestPlans;
  }

  public getLatestTasksMap(): Map<string, any> {
    return this.latestTasks;
  }

  public getLatestTelemetry(): any[] {
    return Array.from(this.latestTelemetry.values());
  }

  public getLatestForecasts(): any[] {
    return Array.from(this.latestForecasts.values());
  }


  getSlidingWindows() {
    return Array.from(this.slidingWindows.values());
  }

  getHourlyWindows() {
    return Array.from(this.hourlyWindows.values());
  }

  getAlerts() {
    return this.alerts;
  }

  ackAlert(alertId: string) {
    const alert = this.alerts.find(a => a.alert_id === alertId);
    if (alert) {
      alert.ack = true;
      alert.ack_at = Date.now();
    }
    return alert || { status: 'NOT_FOUND' };
  }

  getIrrigationPlans() {
    return this.irrigationPlans;
  }

  approvePlan(planId: string, managerNote?: string) {
    const plan = this.irrigationPlans.find(p => p.plan_id === planId);
    if (plan) {
      plan.status = 'APPROVED';
      plan.approved_at = Date.now();
      plan.manager_note = managerNote || 'Approved via Control Room Dashboard';
      this.eventsGateway.broadcast('IRRIGATION_PLAN_UPDATED', plan);
    }
    return plan || { status: 'NOT_FOUND' };
  }

  rejectPlan(planId: string, reason?: string) {
    const plan = this.irrigationPlans.find(p => p.plan_id === planId);
    if (plan) {
      plan.status = 'REJECTED';
      plan.rejected_at = Date.now();
      plan.reject_reason = reason || 'Rejected by Farm Manager';
      this.eventsGateway.broadcast('IRRIGATION_PLAN_UPDATED', plan);
    }
    return plan || { status: 'NOT_FOUND' };
  }

  getInspectionTasks() {
    return this.inspectionTasks;
  }

  createInspectionTask(taskData: any) {
    const newTask = {
      task_id: `TASK-${Date.now()}`,
      device_id: taskData.device_id || 'PUMP_01',
      description: taskData.description || 'Routine Field Check',
      assigned_to: taskData.assigned_to || 'Field Operator',
      status: 'OPEN',
      created_at: Date.now(),
    };
    this.inspectionTasks.unshift(newTask);
    this.eventsGateway.broadcast('INSPECTION_TASK', newTask);
    return newTask;
  }

  verifyTask(taskId: string, verifierNote?: string) {
    const task = this.inspectionTasks.find(t => t.task_id === taskId);
    if (task) {
      task.status = 'VERIFIED';
      task.verified_at = Date.now();
      task.verifier_note = verifierNote || 'Verified on site';
      this.eventsGateway.broadcast('INSPECTION_TASK_UPDATED', task);
    }
    return task || { status: 'NOT_FOUND' };
  }

  getAgentLogs() {
    return this.agentLogs;
  }

  getAgentEvents() {
    return this.agentEvents;
  }

  async handleAIQuery(prompt: string) {
    const telemetry = this.getLatestTelemetry();
    let reply = `[SMURF Multi-Agent Copilot]\n\n`;
    reply += `📊 Trạng thái hiện tại của Nông trường:\n`;

    if (telemetry.length === 0) {
      reply += `- Đang chờ dữ liệu cảm biến từ hệ thống Redpanda Kafka...\n`;
    } else {
      telemetry.forEach(dev => {
        const id = dev.device_id || dev.device_code || 'DEV';
        if (id.includes('SOIL')) {
          reply += `- Cảm biến đất ${id}: Độ ẩm ${dev.soil_moisture ?? '--'}%, Nhiệt độ đất ${dev.temperature ?? '--'}°C\n`;
        } else if (id.includes('WEATHER')) {
          reply += `- Trạm thời tiết ${id}: Nhiệt độ ${dev.temperature ?? '--'}°C, Độ ẩm không khí ${dev.humidity ?? '--'}%\n`;
        } else if (id.includes('TANK')) {
          reply += `- Bồn nước ${id}: Mực nước ${dev.level ?? '--'}%\n`;
        } else if (id.includes('PUMP')) {
          reply += `- Trạm bơm ${id}: Trạng thái ${dev.status ?? 'OFF'}, Lưu lượng ${dev.flow_rate ?? 0} L/m\n`;
        }
      });
    }

    reply += `\n🤖 Khuyên dùng của Multi-Agent System:\n`;
    const soil = telemetry.find(t => (t.device_id || '').includes('SOIL'));
    if (soil && (soil.soil_moisture || 100) < 35) {
      reply += `⚠️ CẢNH BÁO ĐỘ ẨM ĐẤT THẤP (${soil.soil_moisture}% < 35%). Khuyên dùng: Kích hoạt Kế hoạch tưới 450L ngay lập tức!`;
    } else {
      reply += `✅ Tất cả các chỉ số nông trường đang ở trạng thái an toàn tối ưu.`;
    }

    const resultPayload = {
      query_id: `QRY-${Date.now()}`,
      prompt,
      answer: reply,
      timestamp: Date.now(),
    };

    this.eventsGateway.broadcast('AI_CHAT_RESPONSE', resultPayload);
    return resultPayload;
  }

  // --- KAFKA PRODUCER HELPER METHODS ---


  public async publishRequest(
    promptOrObj: string | { prompt: string; session_id?: string },
    sessionId?: string,
  ): Promise<{ request_id: string; session_id: string; prompt: string }> {
    let prompt: string;
    let sessId: string;

    if (typeof promptOrObj === 'object' && promptOrObj !== null) {
      prompt = promptOrObj.prompt;
      sessId = promptOrObj.session_id || `SESS-${randomUUID()}`;
    } else {
      prompt = String(promptOrObj);
      sessId = sessionId || `SESS-${randomUUID()}`;
    }

    const requestId = `REQ-${randomUUID()}`;
    const payload = {
      request_id: requestId,
      session_id: sessId,
      prompt,
      created_at: new Date().toISOString(),
      source: 'OPERATOR_WEB_UI',
    };

    if (!this.producerReady) throw new ServiceUnavailableException('Kafka producer is unavailable');
    try {
      await this.producer.send({
        topic: this.topicRequests,
        messages: [{ key: requestId, value: JSON.stringify(payload) }],
      });
    } catch {
      throw new ServiceUnavailableException('Kafka could not publish the operator request');
    }

    this.logger.log(`Operator request ${requestId} published`);
    return payload;
  }

  public async publishBatch(topic: string, messages: { key: string; value: string }[]): Promise<boolean> {
    if (!this.producerReady || !messages.length) return false;
    try {
      await this.producer.send({
        topic,
        messages,
      });
      return true;
    } catch (err: any) {
      this.logger.warn(`Could not publish batch (${messages.length}) to ${topic}: ${err?.message}`);
      return false;
    }
  }

  public async publishAction(topic: string, param1: any, param2?: any): Promise<boolean> {
    if (!this.producerReady) return false;
    let key: string;
    let payload: any;

    if (param2 !== undefined) {
      key = String(param1);
      payload = param2;
    } else {
      payload = param1;
      key = String(payload?.plan_id || payload?.task_id || payload?.request_id || payload?.action || 'ACTION');
    }

    try {
      await this.producer.send({
        topic,
        messages: [{ key, value: JSON.stringify(payload) }],
      });
      return true;
    } catch (err: any) {
      this.logger.warn('Could not publish operator action to Kafka');
      return false;
    }
  }
}
