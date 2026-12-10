import { Injectable, Logger } from '@nestjs/common';
import * as http from 'http';
import type { Duplex } from 'stream';
import { RawData, WebSocket, WebSocketServer } from 'ws';
import * as Y from 'yjs';
import { AuthContextResolver } from '@postmill-ai/nestjs-libraries/auth/auth-context.resolver';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';

interface RoomClients {
  clients: Set<WebSocket>;
  ydoc: Y.Doc;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

// HTTP re-runs its guards on every request. A long-lived design socket re-checks
// its membership and design access on this interval so a demoted member or a
// design deleted elsewhere stops participating within a minute, not on reconnect.
const REAUTHZ_INTERVAL_MS = 60_000;

// A client may push its full document while authentication is still running.
// Cap that pre-auth buffer so an unauthenticated peer cannot make the server
// hold an unbounded amount of memory; crossing the cap closes the socket.
const MAX_PENDING_BYTES = 4 * 1024 * 1024;

const rawDataBytes = (data: RawData): number => {
  if (Array.isArray(data)) {
    return data.reduce((total, chunk) => total + chunk.length, 0);
  }
  return Buffer.isBuffer(data) ? data.length : data.byteLength;
};

export interface CollaborationIdentity {
  userId: string;
  orgId: string;
  isSuperAdmin: boolean;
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

  constructor(
    private readonly _authContext: AuthContextResolver,
    private readonly _designService: DesignService,
    private readonly _rolesService: RolesService
  ) {}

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

      // Frames can arrive while authentication and room authorization run. The
      // client pushes its full Yjs state immediately on connect, so dropping
      // them loses offline edits. Keep them in arrival order and replay them
      // through the permission-checked handler once access is granted.
      const pendingMessages: RawData[] = [];
      let pendingBytes = 0;

      const discardBuffer = () => {
        pendingMessages.length = 0;
        pendingBytes = 0;
      };

      function onPendingClose() {
        stopBuffering();
        discardBuffer();
      }

      function bufferMessage(data: RawData) {
        pendingBytes += rawDataBytes(data);
        if (pendingBytes > MAX_PENDING_BYTES) {
          stopBuffering();
          discardBuffer();
          socket.close(1009, 'Message too big');
          return;
        }
        pendingMessages.push(data);
      }

      function stopBuffering() {
        socket.off('message', bufferMessage);
        socket.off('close', onPendingClose);
      }

      socket.on('message', bufferMessage);
      socket.on('close', onPendingClose);

      this._authenticate(token, req, cookies)
        .then(async (identity) => {
          if (!identity) {
            stopBuffering();
            discardBuffer();
            socket.close(4002, 'Invalid token');
            return;
          }
          const rawRoom = url.searchParams.get('room') || 'default';
          const access = await this._authorizeRoom(rawRoom, identity);
          if (!access) {
            stopBuffering();
            discardBuffer();
            socket.close(4003, 'Design access denied');
            return;
          }
          stopBuffering();
          // The client may have disconnected while the authorization lookups ran.
          // Its `close` event has already fired, so joining now would leak a room
          // member (and its re-authorization timer) that is never cleaned up.
          // Drop the buffered frames in that case too.
          const replay = pendingMessages.slice();
          discardBuffer();
          if (socket.readyState !== WebSocket.OPEN) return;
          this._handleConnection(
            socket,
            url,
            identity,
            access.canWrite,
            replay
          );
        })
        .catch(() => {
          stopBuffering();
          discardBuffer();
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
      isSuperAdmin: result.context.isSuperAdmin,
    };
  }

  private async _authorizeRoom(
    rawRoom: string,
    identity: CollaborationIdentity
  ): Promise<{ canWrite: boolean } | null> {
    if (!rawRoom.startsWith('design_')) return { canWrite: true };

    const designId = rawRoom.slice('design_'.length);
    if (!designId) return null;

    const [design, effective] = await Promise.all([
      this._designService.getDesign(identity.orgId, designId),
      identity.isSuperAdmin
        ? Promise.resolve(null)
        : this._rolesService.getEffectivePermissions(
            identity.orgId,
            identity.userId
          ),
    ]);
    if (!design) return null;
    if (identity.isSuperAdmin) return { canWrite: true };

    const permissions = effective?.permissions ?? [];
    const canManage = permissions.includes('media:manage');
    if (!canManage && !permissions.includes('media:read')) return null;

    return {
      canWrite: canManage || permissions.includes('media:update'),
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

  private _handleConnection(
    socket: WebSocket,
    url: URL,
    identity: CollaborationIdentity,
    initialCanWrite: boolean,
    pendingMessages: RawData[]
  ) {
      const rawRoom = url.searchParams.get('room') || 'default';
      const roomName = `${identity.orgId}:${rawRoom}`;
      let canWrite = initialCanWrite;
      let reauthzTimer: ReturnType<typeof setInterval> | undefined;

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

      if (rawRoom.startsWith('design_')) {
        reauthzTimer = setInterval(() => {
          this._authorizeRoom(rawRoom, identity)
            .then((access) => {
              if (!access) {
                socket.close(4003, 'Design access denied');
                return;
              }
              canWrite = access.canWrite;
            })
            .catch(() => {
              // A transient lookup failure keeps the last known access rather
              // than dropping a valid collaborator mid-session.
            });
        }, REAUTHZ_INTERVAL_MS);
      }

      const initialState = Y.encodeStateAsUpdate(room.ydoc);
      socket.send(initialState);

      const handleMessage = (data: RawData) => {
        if (!canWrite) return;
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
      };
      socket.on('message', handleMessage);
      for (const data of pendingMessages) {
        handleMessage(data);
      }

      socket.on('close', () => {
        if (reauthzTimer) {
          clearInterval(reauthzTimer);
          reauthzTimer = undefined;
        }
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
