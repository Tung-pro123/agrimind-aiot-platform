import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, WebSocket } from 'ws';
import { IncomingMessage } from 'node:http';
import { Sessions, allowedOrigins } from '../../session';

@WebSocketGateway({ path: '/ws' })
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  constructor(private readonly sessions: Sessions) {}
  private activeClients = new Map<WebSocket, string>();

  handleConnection(client: WebSocket, req: IncomingMessage) {
    const cookie = req.headers.cookie;
    const user = this.sessions.currentUser(cookie);
    if ((req.headers.origin && !allowedOrigins.includes(req.headers.origin)) || !user || user.role === 'ADMIN') {
      client.close(1008);
      return;
    }
    this.activeClients.set(client, cookie);
    console.log(`[NestJS WebSocket] Client connected. Total: ${this.activeClients.size}`);
  }

  handleDisconnect(client: WebSocket) {
    this.activeClients.delete(client);
    console.log(`[NestJS WebSocket] Client disconnected. Total: ${this.activeClients.size}`);
  }

  broadcast(type: string, data: any) {
    const payload = JSON.stringify({ type, data, timestamp: Date.now() });
    this.activeClients.forEach((cookie, client) => {
      if (!this.sessions.valid(cookie)) {
        this.activeClients.delete(client);
        client.close(1008);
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
