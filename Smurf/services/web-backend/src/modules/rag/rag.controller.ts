import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpException,
  HttpStatus,
  Logger,
  OnModuleInit,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { Sessions, type SessionUser } from '../../session';
import { ForumService } from '../forum/forum.service';

@Controller('api/v1/rag')
export class RagController implements OnModuleInit {
  private readonly logger = new Logger(RagController.name);
  private readonly agentCoreUrl: string;

  constructor(
    private readonly sessions: Sessions,
    private readonly forumService: ForumService,
  ) {
    this.agentCoreUrl = (process.env.AGENT_CORE_URL || 'http://localhost:8100').replace(/\/+$/, '');
  }

  onModuleInit() {
    // Sync initial verified forum answers into RAG shortly after boot
    const timer = setTimeout(() => {
      void this.pushVerifiedForumPosts().catch(() => {});
    }, 6000);
    timer.unref();
  }

  private requireUser(req: Request): SessionUser {
    const user = this.sessions.currentUser(req.headers.cookie);
    if (!user) throw new UnauthorizedException('Vui lòng đăng nhập.');
    return user;
  }

  private requireKnowledgeManager(req: Request): SessionUser {
    const user = this.requireUser(req);
    if (user.role !== 'ADMIN' && user.role !== 'EXPERT') {
      throw new ForbiddenException('Chỉ Quản trị viên hoặc Chuyên gia nông nghiệp mới được quản lý tài liệu tri thức.');
    }
    return user;
  }

  private async forwardJson(path: string, options?: RequestInit, timeoutMs = 60000) {
    try {
      const response = await fetch(`${this.agentCoreUrl}${path}`, {
        ...options,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        throw new HttpException(
          data?.detail || data?.message || 'Dịch vụ RAG xử lý yêu cầu thất bại.',
          response.status,
        );
      }
      return data;
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      this.logger.warn(`RAG upstream error on ${path}: ${err?.message || err}`);
      throw new HttpException(
        'Dịch vụ RAG (agent-core) đang bận hoặc chưa khởi động.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
  }

  private async pushVerifiedForumPosts() {
    const posts = this.forumService.getVerifiedPostsForRag();
    if (!posts.length) return { received: 0, indexed: 0 };
    return this.forwardJson(
      '/api/v1/rag/ingest/forum',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ posts }),
      },
      15000,
    );
  }

  @Post('ask')
  async ask(@Req() req: Request, @Body() body: any) {
    const user = this.requireUser(req);
    const question = typeof body?.question === 'string' ? body.question.trim() : '';
    if (question.length < 2) {
      throw new BadRequestException('Vui lòng nhập câu hỏi (ít nhất 2 ký tự).');
    }
    return this.forwardJson(
      '/api/v1/rag/ask',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question,
          user_id: String(user.id),
          include_farm_context: body?.include_farm_context !== false,
          crop_filter: typeof body?.crop_filter === 'string' ? body.crop_filter : null,
          source_filter: typeof body?.source_filter === 'string' ? body.source_filter : null,
          top_k: Number.isInteger(body?.top_k) ? body.top_k : 5,
          fast_only: Boolean(body?.fast_only),
        }),
      },
      65000,
    );
  }

  @Get('history')
  history(@Req() req: Request, @Query('limit') limit = '20') {
    const user = this.requireUser(req);
    const parsedLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    return this.forwardJson(
      `/api/v1/rag/history?user_id=${encodeURIComponent(String(user.id))}&limit=${parsedLimit}`,
      undefined,
      8000,
    );
  }

  @Get('documents')
  listDocuments(@Req() req: Request) {
    this.requireUser(req);
    return this.forwardJson('/api/v1/rag/documents', undefined, 8000);
  }

  @Post('documents')
  uploadDocument(@Req() req: Request, @Body() body: any) {
    const user = this.requireKnowledgeManager(req);
    return this.forwardJson(
      '/api/v1/rag/documents',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: body?.title,
          filename: body?.filename || 'document.md',
          content: body?.content,
          content_base64: body?.content_base64,
          crop_tags: Array.isArray(body?.crop_tags) ? body.crop_tags : undefined,
          uploaded_by: `${user.name} (${user.roleLabel})`,
        }),
      },
      20000,
    );
  }

  @Delete('documents/:docId')
  deleteDocument(@Req() req: Request, @Param('docId') docId: string) {
    this.requireKnowledgeManager(req);
    return this.forwardJson(
      `/api/v1/rag/documents/${encodeURIComponent(docId)}`,
      { method: 'DELETE' },
      10000,
    );
  }

  @Post('sync-forum')
  syncForum(@Req() req: Request) {
    this.requireKnowledgeManager(req);
    return this.pushVerifiedForumPosts();
  }
}
