import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { OnModuleInit, Optional } from '@nestjs/common';
import { Server, WebSocket } from 'ws';
import { IncomingMessage } from 'node:http';
import { Sessions, allowedOrigins, type RoleCode } from '../../session';
import { PgService, isMultiTenantEnabled } from '../pg/pg.service';
import { TenantRepository } from '../pg/tenant.repository';

interface ClientMeta {
  cookie: string;
  userId: number;
  role: RoleCode;
  tenantId: string | null;
  permVersion: number;
  zoneIds: Set<string> | null;
  deviceIds: Set<string> | null;
  sources: Set<string>;
}

const MAX_CLIENT_BUFFER_BYTES = Number(process.env.WS_MAX_CLIENT_BUFFER_BYTES || 512 * 1024);

@WebSocketGateway({ path: '/ws' })
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit {
  @WebSocketServer()
  server: Server;

  private activeClients = new Map<WebSocket, ClientMeta>();
  private eventSeq = 0;

  constructor(
    private readonly sessions: Sessions,
    @Optional() private readonly tenantRepo?: TenantRepository,
    @Optional() private readonly pg?: PgService,
  ) {}

  onModuleInit() {
    if (!this.pg || !isMultiTenantEnabled()) return;
    this.pg.subscribeGatewayControl(msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.action === 'REVOKE_TENANT' && typeof msg.tenantId === 'string') {
        this.disconnectTenant(msg.tenantId, Number(msg.permVersion || 0), Boolean(msg.revoked));
      } else if (msg.action === 'EMIT_TENANT' && typeof msg.tenantId === 'string' && typeof msg.type === 'string') {
        this.emitToTenant(msg.tenantId, msg.type, msg.data, msg.scope);
      }
    });
  }

  async handleConnection(client: WebSocket, req: IncomingMessage) {
    const cookie = req.headers.cookie;
    const user = this.sessions.currentUser(cookie);
    if ((req.headers.origin && !allowedOrigins.includes(req.headers.origin)) || !user || !cookie) {
      client.close(1008);
      return;
    }

    let tenantId: string | null = null;
    let permVersion = 1;
    if (isMultiTenantEnabled() && user.role !== 'ADMIN' && user.role !== 'EXPERT') {
      if (!this.tenantRepo) {
        client.close(1011);
        return;
      }
      try {
        const state = await this.tenantRepo.ensureTenantForUser(user.id, user.name);
        if (state.status !== 'ACTIVE') {
          client.close(1008);
          return;
        }
        tenantId = state.tenantId;
        permVersion = state.permVersion;
      } catch {
        // Fail-closed if auth/tenant store unavailable
        client.close(1011);
        return;
      }
    }

    const meta: ClientMeta = {
      cookie,
      userId: user.id,
      role: user.role,
      tenantId,
      permVersion,
      zoneIds: null,
      deviceIds: null,
      sources: new Set(['live']),
    };
    this.activeClients.set(client, meta);

    // Handle scoped client subscription updates (always confined to server-derived tenantId)
    client.on('message', raw => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg?.action === 'subscribe') {
          meta.zoneIds =
            Array.isArray(msg.zoneIds) && msg.zoneIds.length
              ? new Set(msg.zoneIds.filter((v: unknown) => typeof v === 'string'))
              : null;
          meta.deviceIds =
            Array.isArray(msg.deviceIds) && msg.deviceIds.length
              ? new Set(msg.deviceIds.filter((v: unknown) => typeof v === 'string'))
              : null;
          meta.sources =
            Array.isArray(msg.sources) && msg.sources.length
              ? new Set(msg.sources.filter((v: unknown) => ['live', 'test', 'sim'].includes(String(v))))
              : new Set(['live']);
          if (client.readyState === WebSocket.OPEN) {
            client.send(
              JSON.stringify({
                schema_version: 2,
                type: 'SUBSCRIBED',
                tenant_id: meta.tenantId,
                perm_version: meta.permVersion,
                sources: Array.from(meta.sources),
                timestamp: Date.now(),
              }),
            );
          }
        }
      } catch {
        // Ignore malformed control frames
      }
    });

    if (client.readyState === WebSocket.OPEN) {
      client.send(
        JSON.stringify({
          schema_version: 2,
          type: 'CONNECTED',
          tenant_id: meta.tenantId,
          perm_version: meta.permVersion,
          timestamp: Date.now(),
        }),
      );
    }

    console.log(
      `[NestJS WebSocket] Client connected (role=${user.role}, tenant=${tenantId ?? 'none'}). Total: ${this.activeClients.size}`,
    );
  }

  handleDisconnect(client: WebSocket) {
    this.activeClients.delete(client);
  }

  /**
   * Strictly tenant-scoped delivery (PR05). Drops any event missing tenantId,
   * re-verifies session cookie before every send, applies client zone/device/source filters,
   * and protects memory against slow browsers via bufferedAmount backpressure.
   */
  emitToTenant(
    tenantId: string | null | undefined,
    type: string,
    data: any,
    scope?: { zoneId?: string | null; deviceId?: string | null; source?: string },
  ) {
    if (!tenantId || !tenantId.trim()) return;
    const seq = ++this.eventSeq;
    const payload = JSON.stringify({
      schema_version: 2,
      seq,
      type,
      tenant_id: tenantId,
      data,
      timestamp: Date.now(),
    });
    const isPriority = type.includes('ALERT') || type.includes('REVOKED');

    this.activeClients.forEach((meta, client) => {
      if (meta.tenantId !== tenantId) return;
      const current = this.sessions.currentUser(meta.cookie);
      if (!current || current.id !== meta.userId || current.role === 'ADMIN' || current.role === 'EXPERT') {
        this.activeClients.delete(client);
        client.close(1008);
        return;
      }

      if (scope?.source && meta.sources.size && !meta.sources.has(scope.source)) return;
      if (scope?.zoneId && meta.zoneIds && !meta.zoneIds.has(scope.zoneId)) return;
      if (scope?.deviceId && meta.deviceIds && !meta.deviceIds.has(scope.deviceId)) return;

      if (client.readyState !== WebSocket.OPEN) return;

      // Bound queue for slow browsers (T15): drop coalescable telemetry and request REST resync
      if (!isPriority && client.bufferedAmount > MAX_CLIENT_BUFFER_BYTES) {
        client.send(JSON.stringify({ schema_version: 2, type: 'RESYNC_REQUIRED', seq, timestamp: Date.now() }));
        return;
      }
      client.send(payload);
    });
  }

  /** Immediately disconnects all sockets for a tenant when permissions are revoked or bumped (T10). */
  disconnectTenant(tenantId: string, newPermVersion: number, revoked = false) {
    this.activeClients.forEach((meta, client) => {
      if (meta.tenantId !== tenantId) return;
      if (revoked || meta.permVersion !== newPermVersion) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(
            JSON.stringify({
              schema_version: 2,
              type: 'ACCESS_REVOKED',
              reason: revoked ? 'TENANT_REVOKED' : 'PERMISSION_CHANGED',
              timestamp: Date.now(),
            }),
          );
        }
        this.activeClients.delete(client);
        client.close(1008);
      }
    });
  }

  /** Legacy single-tenant broadcast. In MULTI_TENANT_MODE, strictly restricted to public FORUM_* events! */
  broadcast(type: string, data: any) {
    const isForumEvent = type.startsWith('FORUM_');
    if (isMultiTenantEnabled() && !isForumEvent) {
      // Never leak unscoped private events in multi-tenant mode!
      return;
    }
    const payload = JSON.stringify({ type, data, timestamp: Date.now() });
    this.activeClients.forEach((meta, client) => {
      const current = this.sessions.currentUser(meta.cookie);
      if (!current) {
        this.activeClients.delete(client);
        client.close(1008);
        return;
      }
      if (!isForumEvent && (current.role === 'ADMIN' || current.role === 'EXPERT')) {
        return;
      }
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    });
  }

  getClientCount(): number {
    return this.activeClients.size;
  }
}
