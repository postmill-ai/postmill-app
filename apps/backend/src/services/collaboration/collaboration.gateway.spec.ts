import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import { randomBytes } from 'crypto';
import { AddressInfo, Socket, connect } from 'net';
import WebSocket from 'ws';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { AuthContextResolver } from '@postmill-ai/nestjs-libraries/auth/auth-context.resolver';
import { CollaborationGateway } from './collaboration.gateway';

const FRONTEND_ORIGIN = 'https://app.example.com';
const ORIGINAL_ENV = { ...process.env };

const makeUser = (overrides: Record<string, unknown> = {}) =>
  ({
    id: 'user-1',
    email: 'user@example.com',
    activated: true,
    isSuperAdmin: false,
    password: 'hashed',
    ...overrides,
  }) as any;

const makeOrg = (id: string, membership: Record<string, unknown> = {}) =>
  ({
    id,
    name: `Org ${id}`,
    createdAt: new Date(),
    users: [
      {
        userId: 'user-1',
        disabled: false,
        roleId: 'role-1',
        roleRef: { key: 'member' },
        ...membership,
      },
    ],
  }) as any;

describe('CollaborationGateway socket auth', () => {
  let gateway: CollaborationGateway;
  let server: http.Server;
  let port: number;
  let users: { getUserById: ReturnType<typeof vi.fn> };
  let orgs: {
    getUserOrg: ReturnType<typeof vi.fn>;
    getOrgsByUserId: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    process.env.FRONTEND_URL = FRONTEND_ORIGIN;
    delete process.env.MAIN_URL;
    vi.spyOn(AuthService, 'verifyJWT').mockImplementation((token: string) => {
      if (token === 'valid-token') {
        return { id: 'user-1', exp: 1_000_000_000 } as any;
      }
      throw new Error('invalid jwt');
    });

    users = { getUserById: vi.fn() };
    orgs = { getUserOrg: vi.fn(), getOrgsByUserId: vi.fn() };

    gateway = new CollaborationGateway(
      new AuthContextResolver(users as any, orgs as any)
    );
    server = http.createServer();
    gateway.initialize(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve())
    );
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await gateway.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    // The last client's close schedules the room's five-minute cleanup timer.
    for (const room of (gateway as any).rooms.values()) {
      if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
    }
    (gateway as any).rooms.clear();
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  const connect = (
    opts: { token?: string; cookie?: string; origin?: string | null } = {}
  ): {
    socket: WebSocket;
    closed: Promise<{ code: number; reason: string }>;
    firstMessage: Promise<void>;
  } => {
    const params = opts.token ? `?room=design&token=${opts.token}` : '?room=design';
    const headers: Record<string, string> = {};
    if (opts.origin !== null) headers.origin = opts.origin ?? FRONTEND_ORIGIN;
    if (opts.cookie) headers.cookie = opts.cookie;
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/collaboration${params}`,
      { headers }
    );
    const closed = new Promise<{ code: number; reason: string }>(
      (resolve, reject) => {
        socket.once('close', (code, reason) =>
          resolve({ code, reason: reason.toString() })
        );
        socket.once('error', reject);
      }
    );
    const firstMessage =
      opts.token && opts.token !== 'valid-token'
        ? Promise.resolve()
        : new Promise<void>((resolve) => socket.once('message', () => resolve()));
    return { socket, closed, firstMessage };
  };

  it('rejects a socket for an inactive user', async () => {
    users.getUserById.mockResolvedValue(makeUser({ activated: false }));
    orgs.getOrgsByUserId.mockResolvedValue([makeOrg('org-1')]);

    const { socket, closed } = connect({ token: 'valid-token' });
    socket.on('error', (): void => {});

    await expect(closed).resolves.toMatchObject({ code: 4002 });
    expect(orgs.getOrgsByUserId).not.toHaveBeenCalled();
  });

  it("does not join an org room when the member's membership is disabled", async () => {
    users.getUserById.mockResolvedValue(makeUser());
    orgs.getOrgsByUserId.mockResolvedValue([
      makeOrg('org-disabled', { disabled: true }),
    ]);

    const { socket, closed } = connect({ token: 'valid-token' });
    socket.on('error', (): void => {});

    await expect(closed).resolves.toMatchObject({ code: 4002 });
    expect(gateway.getConnectedCount('org-disabled:design')).toBe(0);
  });

  it('closes a foreign-origin socket with a valid auth cookie', async () => {
    users.getUserById.mockResolvedValue(makeUser());
    orgs.getOrgsByUserId.mockResolvedValue([makeOrg('org-1')]);

    const { socket, closed } = connect({
      cookie: 'auth=valid-token',
      origin: 'https://attacker.example.com',
    });
    socket.on('error', (): void => {});

    await expect(closed).resolves.toMatchObject({ code: 4003 });
    expect(users.getUserById).not.toHaveBeenCalled();
    expect(gateway.getConnectedCount('org-1:design')).toBe(0);
  });

  it('closes a socket with a valid auth cookie but no Origin', async () => {
    users.getUserById.mockResolvedValue(makeUser());
    orgs.getOrgsByUserId.mockResolvedValue([makeOrg('org-1')]);

    const { socket, closed } = connect({
      cookie: 'auth=valid-token',
      origin: null,
    });
    socket.on('error', (): void => {});

    await expect(closed).resolves.toMatchObject({ code: 4003 });
    expect(users.getUserById).not.toHaveBeenCalled();
    expect(gateway.getConnectedCount('org-1:design')).toBe(0);
  });

  it('keeps room join behaviour for a valid user from the frontend origin', async () => {
    users.getUserById.mockResolvedValue(makeUser());
    orgs.getOrgsByUserId.mockResolvedValue([makeOrg('org-1')]);

    const { socket, firstMessage } = connect({ cookie: 'auth=valid-token' });
    await firstMessage;

    expect(gateway.getConnectedCount('org-1:design')).toBe(1);
    socket.close();
  });

  it('honours the requested org cookie like HTTP requests', async () => {
    users.getUserById.mockResolvedValue(makeUser());
    orgs.getOrgsByUserId.mockResolvedValue([
      makeOrg('org-a'),
      makeOrg('org-b'),
    ]);

    const { socket, firstMessage } = connect({
      token: 'valid-token',
      cookie: 'showorg=org-b',
    });
    await firstMessage;

    expect(gateway.getConnectedCount('org-b:design')).toBe(1);
    expect(gateway.getConnectedCount('org-a:design')).toBe(0);
    socket.close();
  });
});

function upgradeRequest(path: string): string {
  return [
    `GET ${path} HTTP/1.1`,
    'Host: localhost',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
    'Sec-WebSocket-Version: 13',
    'Origin: http://localhost:4200',
    '',
    '',
  ].join('\r\n');
}

/**
 * Completes with the response status line, or null when the server wrote
 * nothing within the window (the request was left for another upgrade
 * listener).
 */
function attemptUpgrade(
  port: number,
  path: string,
  waitMs = 300
): Promise<{ statusLine: string | null; buffer: string }> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(upgradeRequest(path));
    });
    let buffer = '';
    let settled = false;
    const finish = (statusLine: string | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ statusLine, buffer });
    };
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      if (buffer.includes('\r\n')) finish(buffer.split('\r\n')[0]);
    });
    socket.on('close', () => finish(null));
    setTimeout(() => finish(null), waitMs);
  });
}

describe('CollaborationGateway upgrade routing', () => {
  let server: http.Server;
  let gateway: CollaborationGateway;
  let port: number;
  const sockets = new Set<Socket>();

  beforeEach(async () => {
    server = http.createServer();
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    gateway = new CollaborationGateway(
      new AuthContextResolver({} as any, {} as any)
    );
    gateway.initialize(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    // Raw upgrade sockets are not tracked by server.close(); end them first.
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await gateway.close();
    // The room cleanup timer is a 5-minute real timer; clear it so the test
    // process does not keep an idle handle open.
    const rooms = (gateway as unknown as { rooms: Map<string, any> }).rooms;
    for (const room of rooms.values()) {
      if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
      room.ydoc.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('leaves non-/collaboration upgrades for Socket.IO instead of aborting them', async () => {
    // `{ server, path }` used to answer this with 400 Bad Request, which broke
    // the AI Designer's /socket.io/ WebSocket upgrade.
    const result = await attemptUpgrade(port, '/socket.io/?EIO=4&transport=websocket');

    expect(result.statusLine).toBeNull();
    expect(result.buffer).toBe('');
  });

  it('still upgrades /collaboration', async () => {
    const result = await attemptUpgrade(port, '/collaboration?room=design_test');

    expect(result.statusLine).toContain('101 Switching Protocols');
  });
});
