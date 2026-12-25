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
  private clientsByTenant = new Map<string, Set<WebSocket>>();
  private eventSeq = 0;
  readonly stats = {
    connectCount: 0,
    disconnectCount: 0,
    telemetryFramesSent: 0,
    resyncRequiredSent: 0,
    droppedNotOpen: 0,
    maxClientBufferedBytes: 0,
  };

  resetStats() {
    this.stats.connectCount = 0;
    this.stats.disconnectCount = 0;
    this.stats.telemetryFramesSent = 0;
    this.stats.resyncRequiredSent = 0;
    this.stats.droppedNotOpen = 0;
    this.stats.maxClientBufferedBytes = 0;
  }

  getStats() {
    return { ...this.stats, activeClients: this.activeClients.size };
  }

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
    if (tenantId) {
      let set = this.clientsByTenant.get(tenantId);
      if (!set) {
        set = new Set();
        this.clientsByTenant.set(tenantId, set);
      }
      set.add(client);
    }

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
    this.stats.connectCount += 1;
  }

  private removeClient(client: WebSocket) {
    const meta = this.activeClients.get(client);
    if (meta?.tenantId) {
      const set = this.clientsByTenant.get(meta.tenantId);
      if (set) {
        set.delete(client);
        if (set.size === 0) this.clientsByTenant.delete(meta.tenantId);
      }
    }
    this.activeClients.delete(client);
  }

  handleDisconnect(client: WebSocket) {
    this.stats.disconnectCount += 1;
    this.removeClient(client);
  }

  /**
   * Strictly tenant-scoped delivery (PR05 / PR26). Uses O(tenant_clients) tenant index
   * and per-frame cookie verification deduplication to avoid starving the event loop under
   * 50+ concurrent WS subscribers @ 100 Hz while keeping instant session/revocation enforcement.
   */
  emitToTenant(
    tenantId: string | null | undefined,
    type: string,
    data: any,
    scope?: { zoneId?: string | null; deviceId?: string | null; source?: string },
  ) {
    if (!tenantId || !tenantId.trim()) return;
    const tenantClients = this.clientsByTenant.get(tenantId);
    if (!tenantClients || tenantClients.size === 0) return;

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
    const cookieValidCache = new Map<string, ReturnType<Sessions['currentUser']>>();

    for (const client of Array.from(tenantClients)) {
      const meta = this.activeClients.get(client);
      if (!meta || meta.tenantId !== tenantId) {
        tenantClients.delete(client);
        continue;
      }
      let current = cookieValidCache.get(meta.cookie);
      if (current === undefined) {
        current = this.sessions.currentUser(meta.cookie);
        cookieValidCache.set(meta.cookie, current);
      }
      if (!current || current.id !== meta.userId || current.role === 'ADMIN' || current.role === 'EXPERT') {
        this.removeClient(client);
        client.close(1008);
        continue;
      }

      if (scope?.source && meta.sources.size && !meta.sources.has(scope.source)) continue;
      if (scope?.zoneId && meta.zoneIds && !meta.zoneIds.has(scope.zoneId)) continue;
      if (scope?.deviceId && meta.deviceIds && !meta.deviceIds.has(scope.deviceId)) continue;

      if (client.readyState !== WebSocket.OPEN) {
        this.stats.droppedNotOpen += 1;
        continue;
      }

      if (client.bufferedAmount > this.stats.maxClientBufferedBytes) {
        this.stats.maxClientBufferedBytes = client.bufferedAmount;
      }

      // Bound queue for slow browsers (T15): drop coalescable telemetry and request REST resync
      if (!isPriority && client.bufferedAmount > MAX_CLIENT_BUFFER_BYTES) {
        this.stats.resyncRequiredSent += 1;
        client.send(JSON.stringify({ schema_version: 2, type: 'RESYNC_REQUIRED', seq, timestamp: Date.now() }));
        continue;
      }
      if (type === 'TELEMETRY_V2') this.stats.telemetryFramesSent += 1;
      client.send(payload);
    }
  }

  /** Immediately disconnects all sockets for a tenant when permissions are revoked or bumped (T10). */
  disconnectTenant(tenantId: string, newPermVersion: number, revoked = false) {
    const tenantClients = this.clientsByTenant.get(tenantId);
    if (!tenantClients) return;
    for (const client of Array.from(tenantClients)) {
      const meta = this.activeClients.get(client);
      if (!meta) continue;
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
        this.removeClient(client);
        client.close(1008);
      }
    }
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
