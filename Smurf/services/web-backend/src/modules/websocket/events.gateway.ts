import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, WebSocket } from 'ws';
import { IncomingMessage } from 'node:http';
import { Sessions, allowedOrigins, type RoleCode } from '../../session';

@WebSocketGateway({ path: '/ws' })
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  constructor(private readonly sessions: Sessions) {}
  private activeClients = new Map<WebSocket, { cookie: string; role: RoleCode }>();

  handleConnection(client: WebSocket, req: IncomingMessage) {
    const cookie = req.headers.cookie;
    const user = this.sessions.currentUser(cookie);
    if ((req.headers.origin && !allowedOrigins.includes(req.headers.origin)) || !user || !cookie) {
      client.close(1008);
      return;
    }
    this.activeClients.set(client, { cookie, role: user.role });
    console.log(`[NestJS WebSocket] Client connected (${user.role}). Total: ${this.activeClients.size}`);
  }

  handleDisconnect(client: WebSocket) {
    this.activeClients.delete(client);
    console.log(`[NestJS WebSocket] Client disconnected. Total: ${this.activeClients.size}`);
  }

  broadcast(type: string, data: any) {
    const payload = JSON.stringify({ type, data, timestamp: Date.now() });
    const isForumEvent = type.startsWith('FORUM_');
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
