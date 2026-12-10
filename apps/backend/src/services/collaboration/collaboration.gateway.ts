import { Injectable, Logger } from '@nestjs/common';
import * as http from 'http';
import type { Duplex } from 'stream';
import { WebSocket, WebSocketServer } from 'ws';
import * as Y from 'yjs';
import { AuthContextResolver } from '@postmill-ai/nestjs-libraries/auth/auth-context.resolver';

interface RoomClients {
  clients: Set<WebSocket>;
  ydoc: Y.Doc;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

export interface CollaborationIdentity {
  userId: string;
  orgId: string;
}

@Injectable()
export class CollaborationGateway {
  private readonly logger = new Logger(CollaborationGateway.name);
  private wss: WebSocketServer | null = null;
  private upgradeServer: http.Server | null = null;
  private upgradeHandler:
    | ((req: http.IncomingMessage, socket: Duplex, head: Buffer) => void)
    | null = null;
  private rooms = new Map<string, RoomClients>();
  private clientRoom = new WeakMap<WebSocket, string>();

  constructor(private readonly _authContext: AuthContextResolver) {}

  initialize(server: http.Server) {
    // Do NOT use `{ server, path }`: the ws package attaches a listener that
    // answers every non-matching upgrade with 400, which kills the AI
    // Designer's /socket.io/ upgrade on this same HTTP server. With noServer we
    // route only /collaboration below and leave all other upgrades to their
    // owner (Socket.IO's engine), so the AI Designer can upgrade to WebSocket.
    const wss = new WebSocketServer({ noServer: true });
    this.wss = wss;

    this.upgradeServer = server;
    this.upgradeHandler = (req, socket, head) => {
      let pathname: string;
      try {
        pathname = new URL(req.url || '/', `http://${req.headers.host}`).pathname;
      } catch {
        return;
      }
      if (pathname !== '/collaboration') return;
      wss.handleUpgrade(req, socket, head, (client) => {
        wss.emit('connection', client, req);
      });
    };
    server.on('upgrade', this.upgradeHandler);

    const allowedOrigins = [process.env.FRONTEND_URL, process.env.MAIN_URL].filter(
      (origin): origin is string => Boolean(origin)
    );

    wss.on('connection', (socket, req) => {
      if (!req.headers.origin || !allowedOrigins.includes(req.headers.origin)) {
        socket.close(4003, 'Invalid origin');
        return;
      }

      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      const cookies = this._parseCookies(req);
      const token = url.searchParams.get('token') || cookies.auth;

      if (!token) {
        socket.close(4001, 'Authentication required');
        return;
      }

      this._authenticate(token, req, cookies).then((identity) => {
        if (!identity) {
          socket.close(4002, 'Invalid token');
          return;
        }
        this._handleConnection(socket, req, url, identity.orgId);
      }).catch(() => {
        socket.close(4002, 'Invalid token');
      });
    });
  }

  /**
   * Socket auth goes through the same resolver as HTTP requests so account
   * activation, membership state, and requested-org selection cannot drift
   * between transports. Resolver failures are collapsed into one close code
   * to avoid revealing whether an account exists or is activated.
   */
  private async _authenticate(
    token: string,
    req: http.IncomingMessage,
    cookies: Record<string, string>
  ): Promise<CollaborationIdentity | null> {
    const result = await this._authContext.resolve({
      jwt: token,
      showOrgId: cookies.showorg || this._header(req, 'showorg'),
      impersonateOrgUserId:
        cookies.impersonate || this._header(req, 'impersonate'),
    });
    if (result.ok === false) {
      return null;
    }
    return {
      userId: result.context.user.id,
      orgId: result.context.org.id,
    };
  }

  async close() {
    const wss = this.wss;
    const server = this.upgradeServer;
    const handler = this.upgradeHandler;
    this.wss = null;
    this.upgradeServer = null;
    this.upgradeHandler = null;
    if (server && handler) {
      server.off('upgrade', handler);
    }
    if (!wss) return;
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }

  private _handleConnection(socket: WebSocket, req: http.IncomingMessage, url: URL, orgId: string) {
      const rawRoom = url.searchParams.get('room') || 'default';
      const roomName = `${orgId}:${rawRoom}`;

      this.logger.log(`Collaboration: client joined room=${roomName}`);

      let room = this.rooms.get(roomName);
      if (!room) {
        room = { clients: new Set(), ydoc: new Y.Doc() };
        this.rooms.set(roomName, room);
      }

      if (room.cleanupTimer) {
        clearTimeout(room.cleanupTimer);
        room.cleanupTimer = undefined;
      }

      room.clients.add(socket);
      this.clientRoom.set(socket, roomName);

      const initialState = Y.encodeStateAsUpdate(room.ydoc);
      socket.send(initialState);

      socket.on('message', (data) => {
        try {
          const update = new Uint8Array(data as ArrayBuffer);
          const currentRoom = this.clientRoom.get(socket);
          if (!currentRoom) return;
          const r = this.rooms.get(currentRoom);
          if (!r) return;
          Y.applyUpdate(r.ydoc, update);

          r.clients.forEach((client) => {
            if (client !== socket && client.readyState === WebSocket.OPEN) {
              client.send(data);
            }
          });
        } catch (err) {
          this.logger.warn(`Failed to apply Yjs update: ${(err as Error).message}`);
        }
      });

      socket.on('close', () => {
        const currentRoom = this.clientRoom.get(socket);
        if (!currentRoom) return;
        const r = this.rooms.get(currentRoom);
        if (!r) return;
        r.clients.delete(socket);
        this.clientRoom.delete(socket);

        if (r.clients.size <= 0) {
          r.cleanupTimer = setTimeout(() => {
            const room = this.rooms.get(currentRoom);
            if (room && room.clients.size <= 0) {
              room.ydoc.destroy();
              this.rooms.delete(currentRoom);
              this.logger.log(`Collaboration: cleaned up room=${currentRoom}`);
            }
          }, 300000);
        }
      });

      socket.on('error', (err) => this.logger.warn(`Socket error: ${err.message}`));
  }

  getConnectedCount(roomName: string): number {
    const room = this.rooms.get(roomName);
    if (!room) return 0;
    return Array.from(room.clients).filter(
      (c) => c.readyState === WebSocket.OPEN
    ).length;
  }

  private _parseCookies(req: http.IncomingMessage): Record<string, string> {
    const cookies: Record<string, string> = {};
    const cookieHeader = req.headers.cookie;
    if (!cookieHeader) return cookies;
    for (const part of cookieHeader.split(';')) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq);
      if (key && !(key in cookies)) {
        cookies[key] = trimmed.slice(eq + 1);
      }
    }
    return cookies;
  }

  private _header(req: http.IncomingMessage, name: string): string | undefined {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  }
}
