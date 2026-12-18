import { Injectable, Logger } from '@nestjs/common';
import * as http from 'http';
import type { Duplex } from 'stream';
import { RawData, WebSocket, WebSocketServer } from 'ws';
import * as Y from 'yjs';
import { AuthContextResolver } from '@postmill-ai/nestjs-libraries/auth/auth-context.resolver';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';

// The frame cap must equal the document cap: on join the client pushes its full
// state, so any document the room accepts must fit in one WebSocket message.
// Eight MiB leaves headroom for designs carrying inline images (ten 256 KiB
// sources is ~2.6 MiB) while keeping 50 retained rooms per organization bounded.
const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = MAX_DOCUMENT_BYTES;
const MAX_ROOMS_PER_ORG = 50;
const MAX_CONNECTIONS_PER_ROOM = 20;

interface RoomClients {
  clients: Set<WebSocket>;
  ydoc: Y.Doc;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  // Upper bound on the encoded Yjs document, kept in sync as updates arrive so
  // steady-state frames do not re-encode the whole document.
  sizeBound: number;
}

// HTTP re-runs its guards on every request. A long-lived design socket re-checks
// its membership and design access on this interval so a demoted member or a
// design deleted elsewhere stops participating within a minute, not on reconnect.
const REAUTHZ_INTERVAL_MS = 60_000;

// A client may push its full document while authentication is still running.
// Cap that pre-auth buffer so an unauthenticated peer cannot make the server
// hold an unbounded amount of memory; crossing the cap closes the socket. The
// cap must match the supported document/frame limit: any state the client can
// legally hold fits in one full-state frame on reconnect, so a smaller buffer
// would close supported designs with a permanent 1009 during delayed auth.
const MAX_PENDING_BYTES = MAX_DOCUMENT_BYTES;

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

interface CollaborationAuthInputs {
  token: string;
  req: http.IncomingMessage;
  cookies: Record<string, string>;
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
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_PAYLOAD_BYTES,
    });
    this.wss = wss;

    this.upgradeServer = server;
    this.upgradeHandler = (req, socket, head) => {
      const pathname = this._parseHandshakeUrl(req).pathname;
      if (pathname !== '/collaboration') return;
      wss.handleUpgrade(req, socket, head, (client) => {
        wss.emit('connection', client, req);
      });
    };
    server.on('upgrade', this.upgradeHandler);

    const allowedOrigins = this._allowedOrigins();
    if (!allowedOrigins.size) {
      this.logger.warn(
        'Both FRONTEND_URL and MAIN_URL are unset: every /collaboration handshake will be rejected.'
      );
    }

    wss.on('connection', (socket, req) => {
      // Attach the error listener before any branch can close the socket.
      // `ws` re-emits receiver errors (such as WS_ERR_EXPECTED_MASK from an
      // unmasked client frame) on the WebSocket, and an EventEmitter 'error'
      // with no listener is rethrown as an uncaught exception. A rejected
      // socket can still receive a frame while its close handshake is in
      // flight, so this must cover the origin, token, auth, and design-access
      // rejection paths too.
      socket.on('error', (err) => this.logger.warn(`Socket error: ${err.message}`));

      if (!this._isAllowedOrigin(req.headers.origin, allowedOrigins)) {
        socket.close(4003, 'Invalid origin');
        return;
      }

      const url = this._parseHandshakeUrl(req);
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
            replay,
            { token, req, cookies }
          );
        })
        .catch(() => {
          stopBuffering();
          discardBuffer();
          // A lookup can fail transiently (connection pool timeout, database
          // restart). That is not a credential refusal: close with a retryable
          // code so the client backs off instead of disabling collaboration.
          socket.close(1011, 'Collaboration temporarily unavailable');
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

  private _allowedOrigins(): Set<string> {
    return new Set(
      [process.env.FRONTEND_URL, process.env.MAIN_URL]
        .filter((origin): origin is string => Boolean(origin && origin.trim()))
        .map((origin) => origin.trim().replace(/\/+$/, ''))
    );
  }

  private _isAllowedOrigin(origin: string | undefined, allowed: Set<string>): boolean {
    if (!origin) return false;
    return allowed.has(origin.replace(/\/+$/, ''));
  }

  private _handleConnection(
    socket: WebSocket,
    url: URL,
    identity: CollaborationIdentity,
    initialCanWrite: boolean,
    pendingMessages: RawData[],
    authInputs: CollaborationAuthInputs
  ) {
      // Defensive: a socket that is already closing/closed must not create or join a
      // room. Callers also check before invoking this, but keeping the guard here
      // makes the join path safe for any future caller.
      if (socket.readyState !== WebSocket.OPEN) return;

      const rawRoom = url.searchParams.get('room') || 'default';
      const roomName = `${identity.orgId}:${rawRoom}`;
      let canWrite = initialCanWrite;
      let reauthzTimer: ReturnType<typeof setInterval> | undefined;

      let room = this.rooms.get(roomName);
      if (!room && this._orgRoomCount(identity.orgId) >= MAX_ROOMS_PER_ORG) {
        // Empty rooms waiting out their cleanup window still count toward the
        // cap. Reclaim one instead of refusing a member for five minutes.
        if (!this._evictEmptyRoom(identity.orgId)) {
          socket.close(4004, 'Organization room limit reached');
          return;
        }
      }
      if (room && room.clients.size >= MAX_CONNECTIONS_PER_ROOM) {
        socket.close(4005, 'Room connection limit reached');
        return;
      }

      this.logger.log(`Collaboration: client joined room=${roomName}`);

      if (!room) {
        room = { clients: new Set(), ydoc: new Y.Doc(), sizeBound: 0 };
        this.rooms.set(roomName, room);
      }

      if (room.cleanupTimer) {
        clearTimeout(room.cleanupTimer);
        room.cleanupTimer = undefined;
      }

      room.clients.add(socket);
      this.clientRoom.set(socket, roomName);

      if (rawRoom.startsWith('design_')) {
        let accessRevoked = false;
        reauthzTimer = setInterval(() => {
          this._authenticate(
            authInputs.token,
            authInputs.req,
            authInputs.cookies
          )
            .then(async (freshIdentity) => {
              if (accessRevoked) return;
              if (
                !freshIdentity ||
                freshIdentity.userId !== identity.userId
              ) {
                // Revoke write access before starting the close handshake so
                // frames the peer sends while the socket is CLOSING are dropped
                // rather than applied to the room.
                accessRevoked = true;
                canWrite = false;
                socket.close(4002, 'Invalid token');
                return;
              }
              if (freshIdentity.orgId !== identity.orgId) {
                accessRevoked = true;
                canWrite = false;
                socket.close(4003, 'Design access denied');
                return;
              }
              const access = await this._authorizeRoom(rawRoom, freshIdentity);
              if (accessRevoked) return;
              if (!access) {
                accessRevoked = true;
                canWrite = false;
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

          // The bound trails the real encoded size (updates can overlap), but
          // it never under-reports it, so the fast path cannot exceed the cap.
          if (r.sizeBound + update.byteLength <= MAX_DOCUMENT_BYTES) {
            Y.applyUpdate(r.ydoc, update);
            r.sizeBound += update.byteLength;
          } else {
            const currentState = Y.encodeStateAsUpdate(r.ydoc);
            if (
              currentState.byteLength + update.byteLength <=
              MAX_DOCUMENT_BYTES
            ) {
              Y.applyUpdate(r.ydoc, update);
              r.sizeBound = currentState.byteLength + update.byteLength;
            } else {
              const candidate = new Y.Doc();
              try {
                Y.applyUpdate(candidate, currentState);
                Y.applyUpdate(candidate, update);
              } catch (err) {
                candidate.destroy();
                throw err;
              }

              const candidateSize = Y.encodeStateAsUpdate(candidate).byteLength;
              if (candidateSize > MAX_DOCUMENT_BYTES) {
                candidate.destroy();
                socket.close(1009, 'Document size limit exceeded');
                return;
              }

              r.ydoc.destroy();
              r.ydoc = candidate;
              r.sizeBound = candidateSize;
            }
          }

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
        if (socket.readyState !== WebSocket.OPEN) break;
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

  }

  private _evictEmptyRoom(orgId: string): boolean {
    const prefix = `${orgId}:`;
    for (const [roomName, room] of this.rooms) {
      if (!roomName.startsWith(prefix) || room.clients.size > 0) continue;
      if (room.cleanupTimer) {
        clearTimeout(room.cleanupTimer);
        room.cleanupTimer = undefined;
      }
      room.ydoc.destroy();
      this.rooms.delete(roomName);
      this.logger.log(`Collaboration: evicted idle room=${roomName}`);
      return true;
    }
    return false;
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

  private _parseHandshakeUrl(req: http.IncomingMessage): URL {
    // Only the path/query string of the handshake request matters here
    // (routing, room, and token). Resolve it against a constant origin: the
    // Host header is client-controlled and may be malformed or empty, and
    // interpolating it into `new URL` threw an uncaught ERR_INVALID_URL after
    // the 101 upgrade (KAN-1702). `req.url` is client input too, so a failed
    // parse falls back to `/` with an empty query instead of escaping the
    // upgrade/connection listeners.
    try {
      return new URL(req.url || '/', 'http://localhost');
    } catch {
      this.logger.warn('Collaboration: malformed handshake URL; ignoring query string');
      return new URL('http://localhost/');
    }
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
