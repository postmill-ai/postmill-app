import { Injectable, Logger } from '@nestjs/common';
import * as http from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import * as Y from 'yjs';
import { AuthContextResolver } from '@postmill-ai/nestjs-libraries/auth/auth-context.resolver';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';

const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
const MAX_ROOMS_PER_ORG = 50;
const MAX_CONNECTIONS_PER_ROOM = 20;

interface RoomClients {
  clients: Set<WebSocket>;
  ydoc: Y.Doc;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

// HTTP re-runs its guards on every request. A long-lived design socket re-checks
// its membership and design access on this interval so a demoted member or a
// design deleted elsewhere stops participating within a minute, not on reconnect.
const REAUTHZ_INTERVAL_MS = 60_000;

export interface CollaborationIdentity {
  userId: string;
  orgId: string;
  isSuperAdmin: boolean;
}

@Injectable()
export class CollaborationGateway {
  private readonly logger = new Logger(CollaborationGateway.name);
  private wss: WebSocketServer | null = null;
  private rooms = new Map<string, RoomClients>();
  private clientRoom = new WeakMap<WebSocket, string>();

  constructor(
    private readonly _authContext: AuthContextResolver,
    private readonly _designService: DesignService,
    private readonly _rolesService: RolesService
  ) {}

  initialize(server: http.Server) {
    this.wss = new WebSocketServer({
      server,
      path: '/collaboration',
      maxPayload: MAX_PAYLOAD_BYTES,
    });

    this.wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      const cookies = this._parseCookies(req);
      const token = url.searchParams.get('token') || cookies.auth;

      if (!token) {
        socket.close(4001, 'Authentication required');
        return;
      }

      this._authenticate(token, req, cookies).then(async (identity) => {
        if (!identity) {
          socket.close(4002, 'Invalid token');
          return;
        }
        const rawRoom = url.searchParams.get('room') || 'default';
        const access = await this._authorizeRoom(rawRoom, identity);
        if (!access) {
          socket.close(4003, 'Design access denied');
          return;
        }
        // The client may have disconnected while the authorization lookups ran.
        // Its `close` event has already fired, so joining now would leak a room
        // member (and its re-authorization timer) that is never cleaned up.
        if (socket.readyState !== WebSocket.OPEN) return;
        this._handleConnection(socket, url, identity, access.canWrite);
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
      isSuperAdmin: result.context.isSuperAdmin,
    };
  }

  private async _authorizeRoom(
    rawRoom: string,
    identity: CollaborationIdentity
  ): Promise<{ canWrite: boolean } | null> {
    if (!rawRoom.startsWith('design_')) return null;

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
    if (!wss) return;
    this.wss = null;
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }

  private _handleConnection(
    socket: WebSocket,
    url: URL,
    identity: CollaborationIdentity,
    initialCanWrite: boolean
  ) {
    const rawRoom = url.searchParams.get('room') || 'default';
    const roomName = `${identity.orgId}:${rawRoom}`;
    let canWrite = initialCanWrite;
    let reauthzTimer: ReturnType<typeof setInterval> | undefined;

    let room = this.rooms.get(roomName);
    if (!room && this._orgRoomCount(identity.orgId) >= MAX_ROOMS_PER_ORG) {
      socket.close(4004, 'Organization room limit reached');
      return;
    }
    if (room && room.clients.size >= MAX_CONNECTIONS_PER_ROOM) {
      socket.close(4005, 'Room connection limit reached');
      return;
    }

    this.logger.log(`Collaboration: client joined room=${roomName}`);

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

    socket.on('message', (data) => {
      if (!canWrite) return;
      try {
        const update = new Uint8Array(data as ArrayBuffer);
        const currentRoom = this.clientRoom.get(socket);
        if (!currentRoom) return;
        const r = this.rooms.get(currentRoom);
        if (!r) return;

        const currentState = Y.encodeStateAsUpdate(r.ydoc);
        if (currentState.byteLength + update.byteLength > MAX_DOCUMENT_BYTES) {
          const candidate = new Y.Doc();
          try {
            Y.applyUpdate(candidate, currentState);
            Y.applyUpdate(candidate, update);
          } catch (err) {
            candidate.destroy();
            throw err;
          }

          if (Y.encodeStateAsUpdate(candidate).byteLength > MAX_DOCUMENT_BYTES) {
            candidate.destroy();
            socket.close(1009, 'Document size limit exceeded');
            return;
          }

          r.ydoc.destroy();
          r.ydoc = candidate;
        } else {
          Y.applyUpdate(r.ydoc, update);
        }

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

  private _orgRoomCount(orgId: string): number {
    const prefix = `${orgId}:`;
    let count = 0;
    for (const roomName of this.rooms.keys()) {
      if (roomName.startsWith(prefix)) count++;
    }
    return count;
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
