import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException,
  Get, HttpException, Injectable, NotFoundException, Optional, Param, Patch, Post, Req, Res,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import { isMultiTenantEnabled } from './modules/pg/pg.service';
import { TenantRepository } from './modules/pg/tenant.repository';

const derive = promisify(scrypt);
const lifetime = 12 * 60 * 60 * 1000;
const cookieName = 'agrimind_session';
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const cookieOptions = {
  httpOnly: true, sameSite: 'lax' as const, path: '/', secure: process.env.COOKIE_SECURE === 'true',
};
export const allowedOrigins = (process.env.WEB_ORIGINS || 'http://localhost:3000,http://127.0.0.1:3000').split(',');

export type RoleCode = 'ADMIN' | 'EXPERT' | 'USER' | 'MANAGER' | 'TECHNICIAN' | 'SUPERVISOR';

export const ROLE_LABELS: Record<RoleCode, string> = {
  ADMIN: 'Quản trị viên',
  EXPERT: 'Chuyên gia nông nghiệp',
  USER: 'Người dùng',
  MANAGER: 'Quản lý nông trại',
  TECHNICIAN: 'Kỹ thuật viên',
  SUPERVISOR: 'Giám sát khu trồng',
};

const VALID_ROLES = new Set<RoleCode>(['ADMIN', 'EXPERT', 'USER', 'MANAGER', 'TECHNICIAN', 'SUPERVISOR']);

function normalizeRole(value: unknown): RoleCode | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const upper = trimmed.toUpperCase() as RoleCode;
  if (VALID_ROLES.has(upper)) return upper;
  for (const [code, label] of Object.entries(ROLE_LABELS)) {
    if (label.toLowerCase() === trimmed.toLowerCase()) return code as RoleCode;
  }
  return null;
}

interface UserRow {
  id: number;
  name: string;
  email: string;
  role: string;
  active: number;
  salt: string;
  digest: string;
  created_at: number;
}

export interface SessionUser {
  id: number;
  email: string;
  name: string;
  role: RoleCode;
  roleLabel: string;
}

function toPublicUser(row: Omit<UserRow, 'salt' | 'digest'>) {
  const role = normalizeRole(row.role) ?? 'USER';
  return {
    id: Number(row.id),
    name: row.name,
    email: row.email,
    role,
    roleLabel: ROLE_LABELS[role],
    active: Boolean(row.active),
    createdAt: Number(row.created_at),
  };
}

@Injectable()
export class Sessions {
  private readonly db: DatabaseSync;
  private readonly attempts = new Map<string, { count: number; until: number }>();
  private readonly sessionCache = new Map<string, { user: SessionUser | null; expiresAt: number; cachedAt: number }>();
  private readonly currentUserStmt: ReturnType<DatabaseSync['prepare']>;

  constructor() {
    const dir = process.env.ACCOUNT_DIR || join(homedir(), '.agrimind');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, 'accounts.sqlite'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL DEFAULT 'USER',
        active INTEGER NOT NULL DEFAULT 1,
        salt TEXT NOT NULL,
        digest TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER,
        expires INTEGER NOT NULL
      );
    `);
    this.ensureSchema();
    this.ensureDefaultAdmin();
    this.ensureDefaultDemoAccounts();
    this.currentUserStmt = this.db.prepare(
      `SELECT u.id, u.email, u.name, u.role, s.expires
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = ? AND s.expires > ? AND u.active = 1`,
    );
  }

  private ensureSchema() {
    const sessionCols = this.db.prepare('PRAGMA table_info(sessions)').all() as unknown as { name: string }[];
    if (!sessionCols.some(c => c.name === 'user_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN user_id INTEGER');
    }
    const userCols = this.db.prepare('PRAGMA table_info(users)').all() as unknown as { name: string }[];
    if (!userCols.some(c => c.name === 'active')) {
      this.db.exec('ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1');
    }

    // Normalize legacy Vietnamese role strings to canonical role codes
    const existing = this.db.prepare('SELECT id, role FROM users').all() as unknown as { id: number; role: string }[];
    for (const row of existing) {
      const normalized = normalizeRole(row.role) ?? 'USER';
      if (normalized !== row.role) {
        this.db.prepare('UPDATE users SET role = ? WHERE id = ?').run(normalized, row.id);
      }
    }
  }

  private ensureDefaultAdmin() {
    const adminExists = this.db.prepare("SELECT id FROM users WHERE role = 'ADMIN' LIMIT 1").get();
    if (adminExists) return;

    const email = (process.env.ADMIN_EMAIL || 'admin@agrimind.vn').trim().toLowerCase();
    const password = process.env.ADMIN_PASSWORD || 'Admin@123';
    const name = process.env.ADMIN_NAME || 'Quản trị viên hệ thống';
    const salt = randomBytes(16).toString('hex');
    const digest = scryptSync(password, salt, 64).toString('hex');

    const conflict = this.db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (conflict) {
      this.db.prepare("UPDATE users SET role = 'ADMIN', active = 1 WHERE email = ?").run(email);
      return;
    }

    this.db.prepare(
      'INSERT INTO users (name, email, role, active, salt, digest, created_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(name, email, 'ADMIN', salt, digest, Date.now());
  }

  private ensureDefaultDemoAccounts() {
    const defaults: { envEmail: string; envPass: string; envName: string; email: string; password: string; name: string; role: RoleCode }[] = [
      {
        envEmail: 'EXPERT_EMAIL',
        envPass: 'EXPERT_PASSWORD',
        envName: 'EXPERT_NAME',
        email: 'chuyengia@agrimind.vn',
        password: 'Expert@123',
        name: 'KS. Lê Minh Khoa (Chuyên gia)',
        role: 'EXPERT',
      },
      {
        envEmail: 'DEMO_USER_EMAIL',
        envPass: 'DEMO_USER_PASSWORD',
        envName: 'DEMO_USER_NAME',
        email: 'nongdan@agrimind.vn',
        password: 'User@123',
        name: 'Nguyễn Văn Hùng (Nhà nông)',
        role: 'USER',
      },
      {
        envEmail: 'DEMO_MANAGER_EMAIL',
        envPass: 'DEMO_MANAGER_PASSWORD',
        envName: 'DEMO_MANAGER_NAME',
        email: 'quanly@agrimind.vn',
        password: 'Manager@123',
        name: 'Trần Thị Lan (Quản lý khu A)',
        role: 'MANAGER',
      },
      {
        envEmail: 'DEMO_TECH_EMAIL',
        envPass: 'DEMO_TECH_PASSWORD',
        envName: 'DEMO_TECH_NAME',
        email: 'kythuat@agrimind.vn',
        password: 'Tech@123',
        name: 'Phạm Hoàng Nam (Kỹ thuật viên)',
        role: 'TECHNICIAN',
      },
    ];

    for (const acc of defaults) {
      const email = (process.env[acc.envEmail] || acc.email).trim().toLowerCase();
      const exists = this.db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (exists) continue;
      const password = process.env[acc.envPass] || acc.password;
      const name = process.env[acc.envName] || acc.name;
      const salt = randomBytes(16).toString('hex');
      const digest = scryptSync(password, salt, 64).toString('hex');
      this.db.prepare(
        'INSERT INTO users (name, email, role, active, salt, digest, created_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
      ).run(name, email, acc.role, salt, digest, Date.now());
    }
  }

  listExperts() {
    const rows = this.db.prepare(
      "SELECT id, name, email, role, active, created_at FROM users WHERE role = 'EXPERT' AND active = 1 ORDER BY id ASC",
    ).all() as unknown as Omit<UserRow, 'salt' | 'digest'>[];
    return rows.map(toPublicUser);
  }

  onModuleDestroy() { this.db.close(); }

  key(cookie?: string) {
    const value = cookie?.split(';').map(s => s.trim()).find(s => s.startsWith(cookieName + '='));
    return value ? hash(value.slice(cookieName.length + 1)) : '';
  }

  currentUser(cookie?: string): SessionUser | null {
    const sessionKey = this.key(cookie);
    if (!sessionKey) return null;
    const now = Date.now();
    const cached = this.sessionCache.get(sessionKey);
    if (cached && now - cached.cachedAt < 1000 && cached.expiresAt > now) {
      return cached.user;
    }
    const row = this.currentUserStmt.get(sessionKey, now) as unknown as
      | { id: number; email: string; name: string; role: string; expires: number }
      | undefined;
    if (!row) {
      this.sessionCache.delete(sessionKey);
      return null;
    }
    const role = normalizeRole(row.role) ?? 'USER';
    const user: SessionUser = {
      id: Number(row.id),
      email: row.email,
      name: row.name,
      role,
      roleLabel: ROLE_LABELS[role],
    };
    this.sessionCache.set(sessionKey, { user, expiresAt: Number(row.expires), cachedAt: now });
    if (this.sessionCache.size > 2000) {
      this.sessionCache.clear();
    }
    return user;
  }

  valid(cookie?: string) {
    return Boolean(this.currentUser(cookie));
  }

  logout(cookie?: string) {
    const sessionKey = this.key(cookie);
    if (sessionKey) this.sessionCache.delete(sessionKey);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionKey);
  }

  private checkRateLimit(ip: string) {
    const now = Date.now();
    const prev = this.attempts.get(ip);
    const attempt = prev && prev.until > now ? prev : { count: 0, until: now + 60000 };
    this.attempts.set(ip, attempt);
    if (++attempt.count > 20) {
      throw new HttpException('Thao tác quá nhanh. Vui lòng thử lại sau một phút.', 429);
    }
  }

  private issueSession(req: Request, res: Response, user: SessionUser) {
    const now = Date.now();
    this.logout(req.headers.cookie);
    const token = randomBytes(32).toString('hex');
    this.db.prepare('DELETE FROM sessions WHERE expires <= ?').run(now);
    this.db.prepare('INSERT INTO sessions (id, user_id, expires) VALUES (?, ?, ?)').run(
      hash(token),
      user.id,
      now + lifetime,
    );
    res.cookie(cookieName, token, { ...cookieOptions, maxAge: lifetime });
    return user;
  }

  private validateCredentials(rawName: unknown, rawEmail: unknown, password: unknown) {
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) {
      throw new BadRequestException('Vui lòng nhập địa chỉ email hợp lệ.');
    }
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      throw new BadRequestException('Mật khẩu cần dài từ 6 đến 128 ký tự.');
    }
    const name = (typeof rawName === 'string' ? rawName.trim() : '') || email.split('@')[0] || 'Người dùng';
    if (name.length > 80) {
      throw new BadRequestException('Họ tên không vượt quá 80 ký tự.');
    }
    return { name, email, password };
  }

  async registerPublicUser(req: Request, res: Response) {
    const { name, email, password } = this.validateCredentials(req.body?.name, req.body?.email, req.body?.password);
    const ip = req.ip || 'local';
    this.checkRateLimit(ip);

    const existing = this.db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      throw new ConflictException('Email này đã được đăng ký. Vui lòng đăng nhập.');
    }

    const salt = randomBytes(16).toString('hex');
    const digest = (await derive(password, salt, 64)) as Buffer;
    // Public registration is strictly locked to USER role.
    const role: RoleCode = 'USER';
    const inserted = this.db.prepare(
      'INSERT INTO users (name, email, role, active, salt, digest, created_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(name, email, role, salt, digest.toString('hex'), Date.now());

    this.attempts.delete(ip);
    return this.issueSession(req, res, {
      id: Number(inserted.lastInsertRowid),
      email,
      name,
      role,
      roleLabel: ROLE_LABELS[role],
    });
  }

  async login(req: Request, res: Response) {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = req.body?.password;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || typeof password !== 'string' || !password) {
      throw new BadRequestException('Vui lòng nhập đầy đủ email và mật khẩu.');
    }

    const ip = req.ip || 'local';
    this.checkRateLimit(ip);

    const user = this.db.prepare(
      'SELECT id, name, email, role, active, salt, digest, created_at FROM users WHERE email = ?',
    ).get(email) as unknown as UserRow | undefined;

    if (!user) {
      throw new UnauthorizedException('Email hoặc mật khẩu chưa đúng.');
    }

    const digest = (await derive(password, user.salt, 64)) as Buffer;
    if (!timingSafeEqual(digest, Buffer.from(user.digest, 'hex'))) {
      throw new UnauthorizedException('Email hoặc mật khẩu chưa đúng.');
    }

    if (!user.active) {
      throw new ForbiddenException('Tài khoản này đang bị khóa. Vui lòng liên hệ quản trị viên.');
    }

    this.attempts.delete(ip);
    const role = normalizeRole(user.role) ?? 'USER';
    return this.issueSession(req, res, {
      id: Number(user.id),
      email: user.email,
      name: user.name,
      role,
      roleLabel: ROLE_LABELS[role],
    });
  }

  // =========================================================================
  // ADMIN ACCOUNT MANAGEMENT OPERATIONS
  // =========================================================================

  listUsers() {
    const rows = this.db.prepare(
      'SELECT id, name, email, role, active, created_at FROM users ORDER BY CASE WHEN role = \'ADMIN\' THEN 0 ELSE 1 END, id DESC',
    ).all() as unknown as Omit<UserRow, 'salt' | 'digest'>[];
    const users = rows.map(toPublicUser);
    return {
      total: users.length,
      roles: Object.entries(ROLE_LABELS).map(([code, label]) => ({ code, label })),
      data: users,
    };
  }

  async adminCreateUser(body: { name?: unknown; email?: unknown; password?: unknown; role?: unknown }) {
    const { name, email, password } = this.validateCredentials(body?.name, body?.email, body?.password);
    const role = normalizeRole(body?.role) ?? 'TECHNICIAN';

    const existing = this.db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      throw new ConflictException('Email này đã tồn tại trong hệ thống.');
    }

    const salt = randomBytes(16).toString('hex');
    const digest = (await derive(password, salt, 64)) as Buffer;
    const now = Date.now();
    const inserted = this.db.prepare(
      'INSERT INTO users (name, email, role, active, salt, digest, created_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(name, email, role, salt, digest.toString('hex'), now);

    return toPublicUser({
      id: Number(inserted.lastInsertRowid),
      name,
      email,
      role,
      active: 1,
      created_at: now,
    });
  }

  async adminUpdateUser(
    targetId: number,
    actorId: number,
    body: { name?: unknown; role?: unknown; active?: unknown; password?: unknown },
  ) {
    const existing = this.db.prepare(
      'SELECT id, name, email, role, active, created_at FROM users WHERE id = ?',
    ).get(targetId) as unknown as Omit<UserRow, 'salt' | 'digest'> | undefined;
    if (!existing) throw new NotFoundException('Không tìm thấy tài khoản.');

    const currentRole = normalizeRole(existing.role) ?? 'USER';
    const nextRole = body?.role !== undefined ? normalizeRole(body.role) : currentRole;
    if (!nextRole) throw new BadRequestException('Vai trò không hợp lệ.');

    const nextActive = body?.active !== undefined ? Boolean(body.active) : Boolean(existing.active);
    const nextName =
      body?.name !== undefined
        ? typeof body.name === 'string' && body.name.trim() && body.name.trim().length <= 80
          ? body.name.trim()
          : (() => { throw new BadRequestException('Họ tên cần từ 1 đến 80 ký tự.'); })()
        : existing.name;

    if (targetId === actorId && (!nextActive || nextRole !== 'ADMIN')) {
      throw new BadRequestException('Không thể tự khóa hoặc hạ quyền quản trị viên đang đăng nhập.');
    }

    const activeAdminCount = Number(
      (this.db.prepare("SELECT COUNT(*) as total FROM users WHERE role = 'ADMIN' AND active = 1").get() as unknown as { total: number })?.total ?? 0,
    );
    if (currentRole === 'ADMIN' && Boolean(existing.active) && (nextRole !== 'ADMIN' || !nextActive) && activeAdminCount <= 1) {
      throw new BadRequestException('Hệ thống cần ít nhất một tài khoản quản trị viên đang hoạt động.');
    }

    if (body?.password !== undefined && body.password !== '') {
      if (typeof body.password !== 'string' || body.password.length < 6 || body.password.length > 128) {
        throw new BadRequestException('Mật khẩu mới cần dài từ 6 đến 128 ký tự.');
      }
      const salt = randomBytes(16).toString('hex');
      const digest = (await derive(body.password, salt, 64)) as Buffer;
      this.db.prepare(
        'UPDATE users SET name = ?, role = ?, active = ?, salt = ?, digest = ? WHERE id = ?',
      ).run(nextName, nextRole, nextActive ? 1 : 0, salt, digest.toString('hex'), targetId);
    } else {
      this.db.prepare('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?').run(
        nextName,
        nextRole,
        nextActive ? 1 : 0,
        targetId,
      );
    }

    // Revoke sessions if account locked or role changed
    if (!nextActive || nextRole !== currentRole) {
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
      this.sessionCache.clear();
    }

    const updated = this.db.prepare(
      'SELECT id, name, email, role, active, created_at FROM users WHERE id = ?',
    ).get(targetId) as unknown as Omit<UserRow, 'salt' | 'digest'>;
    return toPublicUser(updated);
  }

  adminDeleteUser(targetId: number, actorId: number) {
    if (targetId === actorId) {
      throw new BadRequestException('Không thể tự xóa tài khoản quản trị viên đang đăng nhập.');
    }
    const existing = this.db.prepare(
      'SELECT id, role, active FROM users WHERE id = ?',
    ).get(targetId) as unknown as { id: number; role: string; active: number } | undefined;
    if (!existing) throw new NotFoundException('Không tìm thấy tài khoản.');

    const role = normalizeRole(existing.role) ?? 'USER';
    if (role === 'ADMIN' && existing.active) {
      const activeAdmins = Number(
        (this.db.prepare("SELECT COUNT(*) as total FROM users WHERE role = 'ADMIN' AND active = 1").get() as unknown as { total: number })?.total ?? 0,
      );
      if (activeAdmins <= 1) {
        throw new BadRequestException('Không thể xóa quản trị viên hoạt động cuối cùng.');
      }
    }

    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
    this.sessionCache.clear();
    this.db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
    return { deleted: true, id: targetId };
  }
}

@Controller('api/v1/auth')
export class AuthController {
  constructor(
    private readonly sessions: Sessions,
    @Optional() private readonly tenantRepo?: TenantRepository,
  ) {}

  @Get('session')
  async session(@Req() req: Request) {
    const user = this.sessions.currentUser(req.headers.cookie);
    const multiTenant = isMultiTenantEnabled();
    let tenantId: string | null = null;
    let permVersion: number | null = null;
    if (multiTenant && user && user.role !== 'ADMIN' && user.role !== 'EXPERT' && this.tenantRepo) {
      try {
        const state = await this.tenantRepo.ensureTenantForUser(user.id, user.name);
        if (state.status === 'ACTIVE') {
          tenantId = state.tenantId;
          permVersion = state.permVersion;
        }
      } catch {
        // Fail-closed: tenantId remains null if PG unavailable
      }
    }
    return {
      needsSetup: false,
      multiTenantMode: multiTenant,
      id: user?.id ?? null,
      email: user?.email ?? null,
      name: user?.name ?? null,
      role: user?.role ?? null,
      roleLabel: user?.roleLabel ?? null,
      tenantId,
      permVersion,
    };
  }

  @Post('register')
  async register(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const user = await this.sessions.registerPublicUser(req, res);
    if (isMultiTenantEnabled() && this.tenantRepo) {
      try {
        const state = await this.tenantRepo.ensureTenantForUser(user.id, user.name);
        return { ...user, tenantId: state.tenantId, permVersion: state.permVersion, multiTenantMode: true };
      } catch {
        return { ...user, tenantId: null, permVersion: null, multiTenantMode: true };
      }
    }
    return user;
  }

  @Post('login')
  async login(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const user = await this.sessions.login(req, res);
    if (isMultiTenantEnabled() && user.role !== 'ADMIN' && user.role !== 'EXPERT' && this.tenantRepo) {
      try {
        const state = await this.tenantRepo.ensureTenantForUser(user.id, user.name);
        return { ...user, tenantId: state.tenantId, permVersion: state.permVersion, multiTenantMode: true };
      } catch {
        return { ...user, tenantId: null, permVersion: null, multiTenantMode: true };
      }
    }
    return user;
  }

  @Post('logout')
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    this.sessions.logout(req.headers.cookie);
    res.clearCookie(cookieName, cookieOptions);
    return { success: true };
  }
}

@Controller('api/v1/admin/users')
export class AdminUsersController {
  constructor(private readonly sessions: Sessions) {}

  private requireAdmin(req: Request): SessionUser {
    const user = this.sessions.currentUser(req.headers.cookie);
    if (!user) throw new UnauthorizedException('Vui lòng đăng nhập.');
    if (user.role !== 'ADMIN') {
      throw new ForbiddenException('Chỉ quản trị viên mới có quyền quản lý tài khoản.');
    }
    return user;
  }

  @Get()
  list(@Req() req: Request) {
    this.requireAdmin(req);
    return this.sessions.listUsers();
  }

  @Post()
  create(@Req() req: Request, @Body() body: { name?: unknown; email?: unknown; password?: unknown; role?: unknown }) {
    this.requireAdmin(req);
    return this.sessions.adminCreateUser(body);
  }

  @Patch(':id')
  update(
    @Req() req: Request,
    @Param('id') rawId: string,
    @Body() body: { name?: unknown; role?: unknown; active?: unknown; password?: unknown },
  ) {
    const admin = this.requireAdmin(req);
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) throw new BadRequestException('Mã tài khoản không hợp lệ.');
    return this.sessions.adminUpdateUser(id, admin.id, body);
  }

  @Delete(':id')
  remove(@Req() req: Request, @Param('id') rawId: string) {
    const admin = this.requireAdmin(req);
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) throw new BadRequestException('Mã tài khoản không hợp lệ.');
    return this.sessions.adminDeleteUser(id, admin.id);
  }
}
