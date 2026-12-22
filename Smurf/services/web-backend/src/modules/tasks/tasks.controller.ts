import { BadRequestException, Body, ConflictException, Controller, Get, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DbService } from '../db/db.service';
import { KafkaService } from '../kafka/kafka.service';
import { EventsGateway } from '../websocket/events.gateway';

@Controller('api/v1/tasks')
export class TasksController {
  constructor(
    private readonly dbService: DbService,
    private readonly kafkaService: KafkaService,
    private readonly eventsGateway: EventsGateway,
  ) {}

  @Get()
  getTasks(@Query('status') status?: string, @Query('limit') limit = 50) {
    const tasks = this.dbService.getTasks(status, Number(limit) || 50);
    return { total: tasks.length, status_filter: status || 'ALL', data: tasks };
  }

  @Get(':id')
  getTaskById(@Param('id') id: string) {
    const task = this.dbService.getTaskById(id);
    if (!task) throw new NotFoundException('Inspection task not found');
    return task;
  }

  @Post()
  createTask(@Body() body?: { device_id?: string; description?: string; assigned_to?: string }) {
    if (typeof body?.device_id !== 'string' || !body.device_id.trim() ||
        typeof body.description !== 'string' || !body.description.trim()) {
      throw new BadRequestException('Device ID and description are required');
    }
    const task = this.dbService.createTask({
      task_id: 'TASK-' + randomUUID(), device_id: body.device_id.trim(), description: body.description.trim(),
      issue_type: 'MAINTENANCE', severity: 'WARNING', assigned_to: body.assigned_to || 'Field Engineer',
      status: 'OPEN', created_at: Date.now() / 1000,
    });
    this.eventsGateway.broadcast('INSPECTION_TASK', task);
    return task;
  }

  @Patch(':id/verify')
  async verifyTask(@Param('id') id: string, @Body() body?: { engineer?: string; note?: string }) {
    const task = this.getTaskById(id);
    if (task.status === 'CLOSED' && task.verification_status === 'VERIFIED') {
      return { success: true, task_id: id, status: 'CLOSED', verification_status: 'VERIFIED' };
    }
    const updated = this.dbService.updateTaskStatus(id, 'CLOSED', 'VERIFIED');
    if (!updated.success) throw new ConflictException('This task is no longer open for verification');
    const event = {
      ...this.getTaskById(id),
      action: 'VERIFY_INSPECTION',
      engineer: typeof body?.engineer === 'string' ? body.engineer : 'Field Engineer',
      ...(typeof body?.note === 'string' ? { note: body.note } : {}),
      timestamp: Date.now(),
    };
    this.eventsGateway.broadcast('TASK_STATUS_CHANGED', event);
    const published = await this.kafkaService.publishAction(
      process.env.TOPIC_INSPECTION_TASKS || 'topic_inspection_tasks', id, event,
    );
    return { ...updated, kafka_published: published };
  }
}
