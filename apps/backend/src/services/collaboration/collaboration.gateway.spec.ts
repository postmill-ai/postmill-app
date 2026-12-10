import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import { AddressInfo } from 'net';
import WebSocket from 'ws';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { AuthContextResolver } from '@postmill-ai/nestjs-libraries/auth/auth-context.resolver';
import { CollaborationGateway } from './collaboration.gateway';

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
    vi.restoreAllMocks();
  });

  const connect = (
    opts: { token?: string; cookie?: string } = {}
  ): {
    socket: WebSocket;
    closed: Promise<{ code: number; reason: string }>;
    firstMessage: Promise<void>;
  } => {
    const params = opts.token ? `?room=design&token=${opts.token}` : '?room=design';
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/collaboration${params}`,
      opts.cookie ? { headers: { cookie: opts.cookie } } : undefined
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

  it('keeps room join behaviour for a valid user', async () => {
    users.getUserById.mockResolvedValue(makeUser());
    orgs.getOrgsByUserId.mockResolvedValue([makeOrg('org-1')]);

    const { socket, firstMessage } = connect({ token: 'valid-token' });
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
