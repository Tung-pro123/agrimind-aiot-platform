import { Body, ConflictException, Controller, Get, HttpException, NotFoundException, Param, Patch, Post, Query, ServiceUnavailableException } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { KafkaService } from '../kafka/kafka.service';
import { EventsGateway } from '../websocket/events.gateway';

@Controller('api/v1')
export class PlansController {
  private readonly decisionsInProgress = new Set<string>();

  constructor(
    private readonly dbService: DbService,
    private readonly kafkaService: KafkaService,
    private readonly eventsGateway: EventsGateway,
  ) {}

  @Get('plans')
  getPlans(@Query('status') status?: string, @Query('limit') limit = 50) {
    const plans = this.dbService.getPlans(status, Number(limit) || 50);
    return { total: plans.length, status_filter: status || 'ALL', data: plans };
  }

  @Get('irrigation/plans')
  getIrrigationPlans() {
    return this.dbService.getPlans();
  }

  @Get('plans/:id')
  getPlanById(@Param('id') id: string) {
    const plan = this.dbService.getPlanById(id);
    if (!plan) throw new NotFoundException('Irrigation plan not found');
    return plan;
  }

  @Patch('plans/:id/approve')
  approve(@Param('id') id: string, @Body() body?: { operator?: string; manager_note?: string }) {
    return this.decide(id, true, body?.operator, body?.manager_note);
  }

  @Post('irrigation/plans/:id/approve')
  approveLegacy(@Param('id') id: string, @Body() body?: { operator?: string; manager_note?: string }) {
    return this.approve(id, body);
  }

  @Patch('plans/:id/reject')
  reject(@Param('id') id: string, @Body() body?: { operator?: string; reason?: string }) {
    return this.decide(id, false, body?.operator, body?.reason);
  }

  @Post('irrigation/plans/:id/reject')
  rejectLegacy(@Param('id') id: string, @Body() body?: { operator?: string; reason?: string }) {
    return this.reject(id, body);
  }

  private async decide(id: string, approved: boolean, operator?: string, reason?: string) {
    const plan = this.getPlanById(id);
    const status = approved ? 'APPROVED' : 'REJECTED';
    if (plan.status === status) return { plan_id: id, status, success: true };
    if (String(plan.status).toUpperCase() !== 'PENDING_APPROVAL' || this.decisionsInProgress.has(id)) {
      throw new ConflictException('This plan is no longer available for a decision');
    }
    this.decisionsInProgress.add(id);
    try {
      if (plan.session_id && plan.schedule_id) {
        await this.forwardDecision(plan.session_id, approved, typeof reason === 'string' ? reason : undefined);
      }
      const updated = this.dbService.updatePlanStatus(id, status);
      if (!updated.success && this.getPlanById(id).status !== status) {
        throw new ConflictException('This plan already has a decision');
      }
      const event = {
        ...this.getPlanById(id), action: approved ? 'APPROVE_PLAN' : 'REJECT_PLAN',
        operator: typeof operator === 'string' ? operator : 'Farm Manager',
        ...(typeof reason === 'string' ? { reason } : {}), timestamp: Date.now(),
      };
      this.eventsGateway.broadcast('PLAN_STATUS_CHANGED', event);
      const published = await this.kafkaService.publishAction(
        process.env.TOPIC_IRRIGATION_PLANS || 'topic_irrigation_plans', id, event,
      );
      return { plan_id: id, status, success: true, kafka_published: published };
    } finally {
      this.decisionsInProgress.delete(id);
    }
  }

  private async forwardDecision(sessionId: string, approved: boolean, reason?: string) {
    const base = process.env.AGENT_CORE_URL || 'http://localhost:8100';
    let response: Response;
    try {
      response = await fetch(base + '/api/v1/approvals/' + encodeURIComponent(sessionId), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved, reason }), signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new ServiceUnavailableException('Agent-core service unavailable');
    }
    if (!response.ok) throw new HttpException('Agent-core rejected the decision', response.status);
  }
}
