import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from './app.module';
import * as dotenv from 'dotenv';
import * as express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { Sessions, allowedOrigins } from './session';
import { isMultiTenantEnabled } from './modules/pg/pg.service';
import { TenantRepository } from './modules/pg/tenant.repository';

dotenv.config();

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.use(express.json({ limit: '12mb' }));
  app.use(
    '/api/v1/forum/uploads',
    express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '6mb' }),
  );
  app.enableCors({ origin: allowedOrigins, credentials: true });

  const sessions = app.get(Sessions);
  const tenantRepo = app.get(TenantRepository);
  const multiTenant = isMultiTenantEnabled();

  const publicPaths = new Set([
    '/',
    '/api/v1/health',
    '/api/v2/health',
    '/api/v1/auth/session',
    '/api/v1/auth/login',
    '/api/v1/auth/register',
    '/api/v1/auth/logout',
    '/api/v2/iot/ingest',
    ...(multiTenant ? [] : ['/api/v1/iot/ingest']),
  ]);

  const legacyUnscopedPrefixes = [
    '/api/v1/telemetry',
    '/api/v1/devices',
    '/api/v1/crops',
    '/api/v1/plans',
    '/api/v1/irrigation',
    '/api/v1/tasks',
    '/api/v1/requests',
    '/api/v1/agent-logs',
    '/api/v1/agent',
    '/api/v1/alerts',
    '/api/v1/ai',
    '/api/v1/iot',
  ];

  app.use(async (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    // Origin validation (blocks cross-origin browser CSRF)
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) {
      return res.status(403).json({ message: 'Nguồn truy cập không hợp lệ.' });
    }

    // Internal service-to-service endpoints authenticate via X-Internal-Service-Token inside controller
    if (req.path.startsWith('/api/v2/internal/')) {
      return next();
    }

    if (publicPaths.has(req.path)) {
      return next();
    }

    const user = sessions.currentUser(req.headers.cookie);
    if (!user) {
      return res.status(401).json({ message: 'Vui lòng đăng nhập.' });
    }

    // In MULTI_TENANT_MODE, close legacy single-tenant endpoints so no unscoped route can leak data
    if (multiTenant && legacyUnscopedPrefixes.some(p => req.path === p || req.path.startsWith(p + '/'))) {
      return res.status(410).json({
        message: 'Endpoint v1 đã tắt ở chế độ nhiều người dùng. Hãy sử dụng /api/v2/* với phạm vi chủ sở hữu.',
      });
    }

    const isAdminPath = req.path.startsWith('/api/v1/admin');
    const isCommunityOrRag = req.path.startsWith('/api/v1/forum') || req.path.startsWith('/api/v1/rag');
    const isV2FarmPath = req.path.startsWith('/api/v2/');

    if (isAdminPath) {
      if (user.role !== 'ADMIN') {
        return res.status(403).json({ message: 'Chỉ quản trị viên mới có quyền quản lý tài khoản.' });
      }
      return next();
    }

    if (isV2FarmPath) {
      // Platform roles (ADMIN / EXPERT) do NOT automatically gain access to private farm tenants
      if (user.role === 'ADMIN' || user.role === 'EXPERT') {
        return res.status(403).json({
          message: 'Vai trò nền tảng không tự cấp quyền xem dữ liệu trang trại riêng.',
        });
      }
      try {
        const state = await tenantRepo.ensureTenantForUser(user.id, user.name);
        if (state.status !== 'ACTIVE') {
          return res.status(403).json({ message: 'Quyền truy cập không gian dữ liệu đã bị thu hồi.' });
        }
        (req as any).tenantContext = {
          user,
          tenantId: state.tenantId,
          permVersion: state.permVersion,
        };
        return next();
      } catch {
        // Default-deny when auth/tenant store is unavailable
        return res.status(503).json({ message: 'Dịch vụ phân quyền dữ liệu tạm thời chưa sẵn sàng.' });
      }
    }

    if (!isCommunityOrRag) {
      if (user.role === 'ADMIN') {
        return res.status(403).json({
          message: 'Tài khoản quản trị viên chỉ dùng cho quản lý tài khoản, diễn đàn và kho tri thức.',
        });
      }
      if (user.role === 'EXPERT') {
        return res.status(403).json({
          message: 'Tài khoản chuyên gia chỉ truy cập Diễn đàn và Kho tri thức RAG.',
        });
      }
    }

    next();
  });

  app.enableShutdownHooks();
  app.useWebSocketAdapter(new WsAdapter(app));

  const port = process.env.PORT || 8000;
  await app.listen(port);
  console.log(`🚀 [NestJS Backend] Server running on http://localhost:${port} (MULTI_TENANT_MODE=${multiTenant})`);
  console.log(`🔌 [NestJS WebSocket Gateway] Available at ws://localhost:${port}/ws`);
}

bootstrap();
