import { Controller, Post, Get, Param, Body, Res, Logger, HttpException, HttpStatus } from '@nestjs/common';
import { Response } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { KafkaService } from '../kafka/kafka.service';

/**
 * Proxy controller for agent-core Multi-Agent sessions API.
 *
 * Forwards requests from the frontend (port 3000) through web-backend (port 8000)
 * to agent-core (port 8100), avoiding CORS issues and keeping the frontend
 * agnostic of internal service topology.
 *
 * Endpoints:
 *   POST /api/v1/agent/sessions           -> Create new agent session
 *   GET  /api/v1/agent/sessions           -> List all sessions
 *   GET  /api/v1/agent/sessions/:id       -> Get session state
 *   GET  /api/v1/agent/sessions/:id/stream -> SSE live trace (proxy)
 *   POST /api/v1/agent/approvals/:id      -> Approve/reject pending plans
 *   GET  /api/v1/agent/events             -> Get recent agent events from Kafka
 */
@Controller('api/v1/agent')
export class AgentSessionsController {
  private readonly logger = new Logger(AgentSessionsController.name);
  private readonly agentCoreUrl: string;

  constructor(private readonly kafkaService: KafkaService) {
    this.agentCoreUrl = process.env.AGENT_CORE_URL || 'http://localhost:8100';
  }

  /**
   * POST /api/v1/agent/sessions
   * Create a new Multi-Agent session. Proxies to agent-core.
   */
  @Post('sessions')
  async createSession(@Body() body: { user_request: string; user_id?: string; metadata?: any }) {
    if (typeof body?.user_request !== 'string' || !body.user_request.trim()) {
      throw new HttpException('Field "user_request" is required.', HttpStatus.BAD_REQUEST);
    }

    try {
      const response = await fetch(`${this.agentCoreUrl}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });

      if (!response.ok) {
        this.logger.warn(`agent-core returned HTTP ${response.status}`);
        throw new HttpException(
          'Agent-core could not create the session',
          response.status,
        );
      }

      const data = await response.json();
      this.logger.log(`Created agent session: ${data.session_id}`);
      return data;
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      this.logger.error('Failed to reach agent-core');
      throw new HttpException(
        'Agent-core service unavailable. Multi-Agent AI is offline.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
  }

  /**
   * GET /api/v1/agent/sessions
   * List all agent sessions (proxy to agent-core).
   */
  @Get('sessions')
  async listSessions() {
    try {
      const response = await fetch(`${this.agentCoreUrl}/api/v1/sessions`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) {
        return { sessions: [], total: 0, agent_core_status: 'error' };
      }
      return await response.json();
    } catch {
      return { sessions: [], total: 0, agent_core_status: 'offline' };
    }
  }

  /**
   * GET /api/v1/agent/sessions/:id
   * Get session state snapshot (proxy to agent-core).
   */
  @Get('sessions/:id')
  async getSession(@Param('id') sessionId: string) {
    try {
      const response = await fetch(`${this.agentCoreUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) {
        throw new HttpException('Session not found', response.status);
      }
      return await response.json();
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      throw new HttpException('Agent-core service unavailable', HttpStatus.SERVICE_UNAVAILABLE);
    }
  }

  /**
   * GET /api/v1/agent/sessions/:id/stream
   * Proxy SSE (Server-Sent Events) stream from agent-core.
   * This allows the frontend to receive real-time agent event updates.
   */
  @Get('sessions/:id/stream')
  async streamSession(@Param('id') sessionId: string, @Res() res: Response) {
    const abort = new AbortController();
    const disconnect = () => abort.abort();
    res.on('close', disconnect);
    const timeout = setTimeout(disconnect, 5000);
    try {
      const upstream = await fetch(
        `${this.agentCoreUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/stream`,
        { signal: abort.signal },
      );
      if (!upstream.ok || !upstream.body) {
        res.status(upstream.status || 502).end();
        return;
      }
      clearTimeout(timeout);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      await pipeline(Readable.fromWeb(upstream.body as any), res);
    } catch {
      if (!res.destroyed && !res.headersSent) res.status(503).end();
    } finally {
      clearTimeout(timeout);
      res.removeListener('close', disconnect);
    }
  }

  /**
   * POST /api/v1/agent/approvals/:id
   * Approve or reject a pending action plan (proxy to agent-core).
   */
  @Post('approvals/:id')
  async approveSession(
    @Param('id') sessionId: string,
    @Body() body: { approved: boolean; reason?: string },
  ) {
    try {
      if (typeof body?.approved !== 'boolean') throw new HttpException('Field "approved" must be boolean.', 400);
      const response = await fetch(`${this.agentCoreUrl}/api/v1/approvals/${encodeURIComponent(sessionId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });

      if (!response.ok) {
        throw new HttpException('Agent-core rejected the decision', response.status);
      }

      return await response.json();
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      throw new HttpException('Agent-core service unavailable', HttpStatus.SERVICE_UNAVAILABLE);
    }
  }

  /**
   * GET /api/v1/agent/events
   * Get recent agent events received via Kafka (from local cache).
   */
  @Get('events')
  getAgentEvents() {
    return {
      total: this.kafkaService.getAgentEvents().length,
      data: this.kafkaService.getAgentEvents().slice(0, 50),
    };
  }
}
