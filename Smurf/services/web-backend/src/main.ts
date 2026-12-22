import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from './app.module';
import * as dotenv from 'dotenv';
import * as express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { Sessions, allowedOrigins } from './session';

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
  const publicPaths = new Set([
    '/',
    '/api/v1/health',
    '/api/v1/auth/session',
    '/api/v1/auth/login',
    '/api/v1/auth/register',
    '/api/v1/auth/logout',
    '/api/v1/iot/ingest',
  ]);
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) {
      return res.status(403).json({ message: 'Nguồn truy cập không hợp lệ.' });
    }
    if (!publicPaths.has(req.path)) {
      const user = sessions.currentUser(req.headers.cookie);
      if (!user) {
        return res.status(401).json({ message: 'Vui lòng đăng nhập.' });
      }
      const isAdminPath = req.path.startsWith('/api/v1/admin');
      const isCommunityOrRag = req.path.startsWith('/api/v1/forum') || req.path.startsWith('/api/v1/rag');
      if (isAdminPath) {
        if (user.role !== 'ADMIN') {
          return res.status(403).json({ message: 'Chỉ quản trị viên mới có quyền quản lý tài khoản.' });
        }
      } else if (!isCommunityOrRag) {
        if (user.role === 'ADMIN') {
          return res.status(403).json({ message: 'Tài khoản quản trị viên chỉ dùng cho quản lý tài khoản, diễn đàn và kho tri thức.' });
        }
        if (user.role === 'EXPERT') {
          return res.status(403).json({ message: 'Tài khoản chuyên gia chỉ truy cập Diễn đàn và Kho tri thức RAG.' });
        }
      }
    }
    next();
  });
  app.enableShutdownHooks();
  app.useWebSocketAdapter(new WsAdapter(app));

  const port = process.env.PORT || 8000;
  await app.listen(port);
  console.log(`🚀 [NestJS Backend] Server running on http://localhost:${port}`);
  console.log(`🔌 [NestJS WebSocket Gateway] Available at ws://localhost:${port}/ws`);
}

bootstrap();
