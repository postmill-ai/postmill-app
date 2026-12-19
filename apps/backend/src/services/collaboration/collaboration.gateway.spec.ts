import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import { randomBytes } from 'crypto';
import { AddressInfo, Socket, connect } from 'net';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { AuthContextResolver } from '@postmill-ai/nestjs-libraries/auth/auth-context.resolver';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { CollaborationGateway } from './collaboration.gateway';

const FRONTEND_ORIGIN = 'https://app.example.com';
const ORIGINAL_ENV = { ...process.env };
const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = MAX_DOCUMENT_BYTES;
const MAX_ROOMS_PER_ORG = 50;
const MAX_CONNECTIONS_PER_ROOM = 20;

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

function maskedBinaryFrame(payload: Buffer): Buffer {
  const mask = Buffer.from([0x13, 0x37, 0x0a, 0x0b]);
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x82, 0x80 | length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x82;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x82;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) {
    masked[i] ^= mask[i % 4];
  }
  return Buffer.concat([header, mask, masked]);
}

function rawWebSocketUpgrade(port: number, path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
          'Sec-WebSocket-Version: 13',
          `Origin: ${FRONTEND_ORIGIN}`,
          '',
          '',
        ].join('\r\n')
      );
    });
    let response = '';
    const onData = (chunk: Buffer) => {
      response += chunk.toString('latin1');
      if (!response.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      // Keep draining the upgraded socket so server frames (including the
      // close frame) do not back up, while deliberately ignoring them.
      socket.on('data', () => {});
      if (response.startsWith('HTTP/1.1 101')) {
        resolve(socket);
      } else {
        reject(new Error(`upgrade failed: ${response.split('\r\n')[0]}`));
      }
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

describe('CollaborationGateway socket auth', () => {
  let gateway: CollaborationGateway;
  let server: http.Server;
  let port: number;
  let users: {
    getUserById: ReturnType<typeof vi.fn>;
    getSessionById: ReturnType<typeof vi.fn>;
  };
  let orgs: {
    getUserOrg: ReturnType<typeof vi.fn>;
    getOrgsByUserId: ReturnType<typeof vi.fn>;
  };
  let designs: { getDesign: ReturnType<typeof vi.fn> };
  let roles: { getEffectivePermissions: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    process.env.FRONTEND_URL = FRONTEND_ORIGIN;
    delete process.env.MAIN_URL;
    vi.spyOn(AuthService, 'verifyJWT').mockImplementation((token: string) => {
      const userIds: Record<string, string> = {
        'valid-token': 'user-1',
        'editor-token': 'user-editor',
        'viewer-token': 'user-viewer',
      };
      if (userIds[token]) {
        return { id: userIds[token], exp: 1_000_000_000 } as any;
      }
      if (token === 'session-token') {
        return {
          id: 'user-editor',
          exp: 1_000_000_000,
          sid: 'session-1',
        } as any;
      }
      throw new Error('invalid jwt');
    });

    users = { getUserById: vi.fn(), getSessionById: vi.fn() };
    orgs = { getUserOrg: vi.fn(), getOrgsByUserId: vi.fn() };
    designs = {
      getDesign: vi.fn().mockImplementation((_orgId: string, id: string) =>
        Promise.resolve({ id })
      ),
    };
    roles = {
      getEffectivePermissions: vi.fn().mockResolvedValue({
        role: 'editor',
        permissions: ['media:read', 'media:update'],
      }),
    };

    gateway = new CollaborationGateway(
      new AuthContextResolver(users as any, orgs as any),
      designs as unknown as DesignService,
      roles as unknown as RolesService
    );
    server = http.createServer();
    gateway.initialize(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve())
    );
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    vi.useRealTimers();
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
    opts: {
      token?: string;
      cookie?: string;
      room?: string;
      origin?: string | null;
      headers?: Record<string, string>;
    } = {}
  ): {
    socket: WebSocket;
    closed: Promise<{ code: number; reason: string }>;
    firstMessage: Promise<void>;
  } => {
    const params = new URLSearchParams({
      room: opts.room ?? 'design_design-1',
    });
    if (opts.token) params.set('token', opts.token);
    const headers: Record<string, string> = {};
    if (opts.origin !== null) headers.origin = opts.origin ?? FRONTEND_ORIGIN;
    if (opts.cookie) headers.cookie = opts.cookie;
    Object.assign(headers, opts.headers ?? {});
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/collaboration?${params}`,
      { headers }
    );
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      socket.once('close', (code, reason) =>
        resolve({ code, reason: reason.toString() })
      );
    });
    socket.on('error', (): void => {});
    const firstMessage = new Promise<void>((resolve) =>
      socket.once('message', () => resolve())
    );
    return { socket, closed, firstMessage };
  };

  const restart = async (env: { frontendUrl?: string; mainUrl?: string }) => {
    await gateway.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const room of (gateway as any).rooms.values()) {
      if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
    }
    (gateway as any).rooms.clear();
    if (env.frontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = env.frontendUrl;
    if (env.mainUrl === undefined) delete process.env.MAIN_URL;
    else process.env.MAIN_URL = env.mainUrl;

    gateway = new CollaborationGateway(
      new AuthContextResolver(users as any, orgs as any),
      designs as unknown as DesignService,
      roles as unknown as RolesService
    );
    server = http.createServer();
    gateway.initialize(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve())
    );
    port = (server.address() as AddressInfo).port;
  };

  const mockDesignMembers = () => {
    users.getUserById.mockImplementation((id: string) =>
      Promise.resolve(makeUser({ id }))
    );
    orgs.getOrgsByUserId.mockImplementation((id: string) =>
      Promise.resolve([makeOrg('org-1', { userId: id })])
    );
  };

  it('rejects a socket for an inactive user', async () => {
    users.getUserById.mockResolvedValue(makeUser({ activated: false }));
    orgs.getOrgsByUserId.mockResolvedValue([makeOrg('org-1')]);

    const { socket, closed } = connect({ token: 'valid-token' });
    socket.on('error', (): void => {});

    await expect(closed).resolves.toMatchObject({ code: 4002 });
    expect(orgs.getOrgsByUserId).not.toHaveBeenCalled();
  });

  it('closes with a retryable code when the user lookup fails', async () => {
    users.getUserById.mockRejectedValue(new Error('connection pool timeout'));

    const { socket, closed } = connect({ token: 'valid-token' });
    socket.on('error', (): void => {});

    await expect(closed).resolves.toMatchObject({ code: 1011 });
  });

  it('closes with a retryable code when the design lookup fails', async () => {
    mockDesignMembers();
    designs.getDesign.mockRejectedValue(new Error('database restart'));

    const { socket, closed } = connect({ token: 'valid-token' });
    socket.on('error', (): void => {});

    await expect(closed).resolves.toMatchObject({ code: 1011 });
  });

  it("does not join an org room when the member's membership is disabled", async () => {
    users.getUserById.mockResolvedValue(makeUser());
    orgs.getOrgsByUserId.mockResolvedValue([
      makeOrg('org-disabled', { disabled: true }),
    ]);

    const { socket, closed } = connect({ token: 'valid-token' });
    socket.on('error', (): void => {});

    await expect(closed).resolves.toMatchObject({ code: 4002 });
    expect(gateway.getConnectedCount('org-disabled:design_design-1')).toBe(0);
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
    expect(gateway.getConnectedCount('org-1:design_design-1')).toBe(0);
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
    expect(gateway.getConnectedCount('org-1:design_design-1')).toBe(0);
  });

  it('keeps room join behaviour for a valid user from the frontend origin', async () => {
    users.getUserById.mockResolvedValue(makeUser());
    orgs.getOrgsByUserId.mockResolvedValue([makeOrg('org-1')]);

    const { socket, firstMessage } = connect({ cookie: 'auth=valid-token' });
    await firstMessage;

    expect(gateway.getConnectedCount('org-1:design_design-1')).toBe(1);
    socket.close();
  });

  it('accepts a configured origin written with whitespace and a trailing slash', async () => {
    await restart({ frontendUrl: ` ${FRONTEND_ORIGIN}/ ` });
    users.getUserById.mockResolvedValue(makeUser());
    orgs.getOrgsByUserId.mockResolvedValue([makeOrg('org-1')]);

    const { socket, firstMessage } = connect({ cookie: 'auth=valid-token' });
    await firstMessage;

    expect(gateway.getConnectedCount('org-1:design_design-1')).toBe(1);
    socket.close();
  });

  it('fails closed when neither FRONTEND_URL nor MAIN_URL is configured', async () => {
    await restart({});
    users.getUserById.mockResolvedValue(makeUser());
    orgs.getOrgsByUserId.mockResolvedValue([makeOrg('org-1')]);

    const { socket, closed } = connect({ cookie: 'auth=valid-token' });
    socket.on('error', (): void => {});

    await expect(closed).resolves.toMatchObject({ code: 4003 });
    expect(users.getUserById).not.toHaveBeenCalled();
    expect(gateway.getConnectedCount('org-1:design')).toBe(0);
  });

  it('applies and broadcasts an update sent before authentication completes', async () => {
    let resolveDelayedUser!: (user: ReturnType<typeof makeUser>) => void;
    const delayedUser = new Promise<ReturnType<typeof makeUser>>((resolve) => {
      resolveDelayedUser = resolve;
    });
    users.getUserById.mockImplementation((id: string) =>
      id === 'user-editor'
        ? delayedUser
        : Promise.resolve(makeUser({ id }))
    );
    orgs.getOrgsByUserId.mockImplementation((id: string) =>
      Promise.resolve([makeOrg('org-1', { userId: id })])
    );

    const peer = connect({ token: 'valid-token', room: 'design_design-1' });
    await peer.firstMessage;
    const early = connect({ token: 'editor-token', room: 'design_design-1' });
    await new Promise<void>((resolve) => early.socket.once('open', resolve));

    const earlyDoc = new Y.Doc();
    earlyDoc.getText('content').insert(0, 'offline edit');
    const update = Y.encodeStateAsUpdate(earlyDoc);
    earlyDoc.destroy();
    const peerReceived = new Promise<Buffer>((resolve) =>
      peer.socket.once('message', (data) =>
        resolve(Buffer.from(data as Buffer))
      )
    );
    early.socket.send(update);

    await new Promise((resolve) => setTimeout(resolve, 30));
    resolveDelayedUser(makeUser({ id: 'user-editor' }));
    await early.firstMessage;

    const room = (gateway as any).rooms.get('org-1:design_design-1');
    expect(room.ydoc.getText('content').toString()).toBe('offline edit');
    await expect(peerReceived).resolves.toEqual(Buffer.from(update));
    early.socket.close();
    peer.socket.close();
  });

  it('stops replaying buffered updates once a document size check closes the socket', async () => {
    let resolveDelayedUser!: (user: ReturnType<typeof makeUser>) => void;
    const delayedUser = new Promise<ReturnType<typeof makeUser>>((resolve) => {
      resolveDelayedUser = resolve;
    });
    users.getUserById.mockImplementation((id: string) =>
      id === 'user-editor'
        ? delayedUser
        : Promise.resolve(makeUser({ id }))
    );
    orgs.getOrgsByUserId.mockImplementation((id: string) =>
      Promise.resolve([makeOrg('org-1', { userId: id })])
    );

    const peer = connect({
      token: 'valid-token',
      room: 'design_design-1',
    });
    await peer.firstMessage;

    const existing = new Y.Doc();
    existing.getText('content').insert(0, 'x'.repeat(5_000_000));
    const existingUpdate = Y.encodeStateAsUpdate(existing);
    existing.destroy();
    expect(existingUpdate.byteLength).toBeLessThan(MAX_PAYLOAD_BYTES);
    peer.socket.send(existingUpdate);
    await vi.waitFor(() => {
      const room = (gateway as any).rooms.get('org-1:design_design-1');
      expect(room.ydoc.getText('content').length).toBe(5_000_000);
    });

    const early = connect({
      token: 'editor-token',
      room: 'design_design-1',
    });
    await new Promise<void>((resolve) => early.socket.once('open', resolve));

    const tooLarge = new Y.Doc();
    tooLarge.getText('content').insert(0, 'y'.repeat(3_500_000));
    const tooLargeUpdate = Y.encodeStateAsUpdate(tooLarge);
    tooLarge.destroy();
    expect(tooLargeUpdate.byteLength).toBeLessThan(4 * 1024 * 1024);
    const trailing = new Y.Doc();
    trailing.getText('marker').insert(0, 'after-close');
    const trailingUpdate = Y.encodeStateAsUpdate(trailing);
    trailing.destroy();
    early.socket.send(tooLargeUpdate);
    early.socket.send(trailingUpdate);

    await new Promise((resolve) => setTimeout(resolve, 30));
    resolveDelayedUser(makeUser({ id: 'user-editor' }));

    await expect(early.closed).resolves.toMatchObject({ code: 1009 });
    const room = (gateway as any).rooms.get('org-1:design_design-1');
    expect(room.ydoc.getText('content').length).toBe(5_000_000);
    expect(room.ydoc.getText('marker').toString()).toBe('');
    peer.socket.close();
  });

  it('discards an update sent before authentication is refused', async () => {
    let resolveDelayedUser!: (user: ReturnType<typeof makeUser>) => void;
    const delayedUser = new Promise<ReturnType<typeof makeUser>>((resolve) => {
      resolveDelayedUser = resolve;
    });
    users.getUserById.mockImplementation((id: string) =>
      id === 'user-editor'
        ? delayedUser
        : Promise.resolve(makeUser({ id }))
    );
    orgs.getOrgsByUserId.mockImplementation((id: string) =>
      Promise.resolve([makeOrg('org-1', { userId: id })])
    );

    const peer = connect({ token: 'valid-token', room: 'design_design-1' });
    await peer.firstMessage;
    const refused = connect({ token: 'editor-token', room: 'design_design-1' });
    await new Promise<void>((resolve) => refused.socket.once('open', resolve));

    const refusedDoc = new Y.Doc();
    refusedDoc.getText('content').insert(0, 'unauthorized edit');
    refused.socket.send(Y.encodeStateAsUpdate(refusedDoc));
    refusedDoc.destroy();
    resolveDelayedUser(makeUser({ id: 'user-editor', activated: false }));

    await expect(refused.closed).resolves.toMatchObject({ code: 4002 });
    const room = (gateway as any).rooms.get('org-1:design_design-1');
    expect(room.ydoc.getText('content').toString()).toBe('');
    peer.socket.close();
  });

  it('applies a 5 MiB state frame sent before authentication completes', async () => {
    let resolveDelayedUser!: (user: ReturnType<typeof makeUser>) => void;
    const delayedUser = new Promise<ReturnType<typeof makeUser>>((resolve) => {
      resolveDelayedUser = resolve;
    });
    users.getUserById.mockImplementation((id: string) =>
      id === 'user-editor'
        ? delayedUser
        : Promise.resolve(makeUser({ id }))
    );
    orgs.getOrgsByUserId.mockImplementation((id: string) =>
      Promise.resolve([makeOrg('org-1', { userId: id })])
    );

    const early = connect({
      token: 'editor-token',
      room: 'design_design-1',
    });
    await new Promise<void>((resolve) => early.socket.once('open', resolve));

    const stateDoc = new Y.Doc();
    stateDoc.getText('content').insert(0, 'x'.repeat(5_000_000));
    const stateUpdate = Y.encodeStateAsUpdate(stateDoc);
    stateDoc.destroy();
    expect(stateUpdate.byteLength).toBeGreaterThan(4 * 1024 * 1024);
    expect(stateUpdate.byteLength).toBeLessThanOrEqual(MAX_DOCUMENT_BYTES);
    early.socket.send(stateUpdate);

    await new Promise((resolve) => setTimeout(resolve, 30));
    resolveDelayedUser(makeUser({ id: 'user-editor' }));

    const outcome = await Promise.race([
      early.firstMessage.then(() => 'joined'),
      early.closed.then(({ code }) => `closed:${code}`),
    ]);
    expect(outcome).toBe('joined');
    const room = (gateway as any).rooms.get('org-1:design_design-1');
    expect(room.ydoc.getText('content').length).toBe(5_000_000);
    early.socket.close();
  });

  it('closes a connection that exceeds the pre-authentication buffer cap', async () => {
    let resolveDelayedUser!: (user: ReturnType<typeof makeUser>) => void;
    const delayedUser = new Promise<ReturnType<typeof makeUser>>((resolve) => {
      resolveDelayedUser = resolve;
    });
    users.getUserById.mockImplementation((id: string) =>
      id === 'user-editor'
        ? delayedUser
        : Promise.resolve(makeUser({ id }))
    );
    orgs.getOrgsByUserId.mockImplementation((id: string) =>
      Promise.resolve([makeOrg('org-1', { userId: id })])
    );

    const { socket, closed } = connect({
      token: 'editor-token',
      room: 'design_design-1',
    });
    socket.on('error', (): void => {});
    await new Promise<void>((resolve) => socket.once('open', resolve));

    // Eight full megabytes fit; the ninth crosses MAX_PENDING_BYTES.
    for (let i = 0; i < 9; i += 1) {
      socket.send(Buffer.alloc(1024 * 1024));
    }

    await expect(closed).resolves.toMatchObject({ code: 1009 });
    resolveDelayedUser(makeUser({ id: 'user-editor' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((gateway as any).rooms.has('org-1:design_design-1')).toBe(false);
  });

  it('discards buffered frames when the client disconnects during authentication', async () => {
    let resolveDelayedUser!: (user: ReturnType<typeof makeUser>) => void;
    const delayedUser = new Promise<ReturnType<typeof makeUser>>((resolve) => {
      resolveDelayedUser = resolve;
    });
    users.getUserById.mockImplementation((id: string) =>
      id === 'user-editor'
        ? delayedUser
        : Promise.resolve(makeUser({ id }))
    );
    orgs.getOrgsByUserId.mockImplementation((id: string) =>
      Promise.resolve([makeOrg('org-1', { userId: id })])
    );

    const { socket, closed } = connect({
      token: 'editor-token',
      room: 'design_design-1',
    });
    socket.on('error', (): void => {});
    await new Promise<void>((resolve) => socket.once('open', resolve));

    const earlyDoc = new Y.Doc();
    earlyDoc.getText('content').insert(0, 'ghost edit');
    socket.send(Y.encodeStateAsUpdate(earlyDoc));
    earlyDoc.destroy();
    socket.close();
    await closed;

    resolveDelayedUser(makeUser({ id: 'user-editor' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((gateway as any).rooms.has('org-1:design_design-1')).toBe(false);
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

    expect(gateway.getConnectedCount('org-b:design_design-1')).toBe(1);
    expect(gateway.getConnectedCount('org-a:design_design-1')).toBe(0);
    socket.close();
  });

  it('honours the requested org header when the cookie is absent', async () => {
    users.getUserById.mockResolvedValue(makeUser());
    orgs.getOrgsByUserId.mockResolvedValue([
      makeOrg('org-a'),
      makeOrg('org-b'),
    ]);

    const { socket, firstMessage } = connect({
      token: 'valid-token',
      headers: { showorg: 'org-b' },
    });
    await firstMessage;

    expect(gateway.getConnectedCount('org-b:design_design-1')).toBe(1);
    expect(gateway.getConnectedCount('org-a:design_design-1')).toBe(0);
    socket.close();
  });

  it('never joins an org the caller is not an active member of', async () => {
    users.getUserById.mockResolvedValue(makeUser());
    orgs.getOrgsByUserId.mockResolvedValue([
      makeOrg('org-a'),
      makeOrg('org-b'),
    ]);

    // A forged/stale `showorg` must not widen access: the resolver falls back
    // to the caller's first active org, exactly like HTTP.
    const { socket, firstMessage } = connect({
      token: 'valid-token',
      cookie: 'showorg=org-not-a-member',
    });
    await firstMessage;

    expect(gateway.getConnectedCount('org-a:design_design-1')).toBe(1);
    expect(gateway.getConnectedCount('org-b:design_design-1')).toBe(0);
    expect(gateway.getConnectedCount('org-not-a-member:design_design-1')).toBe(
      0
    );
    socket.close();
  });

  it('refuses an unknown room type', async () => {
    mockDesignMembers();

    const { closed } = connect({ token: 'valid-token', room: 'anything' });

    await expect(closed).resolves.toMatchObject({ code: 4003 });
    expect(designs.getDesign).not.toHaveBeenCalled();
    expect(gateway.getConnectedCount('org-1:anything')).toBe(0);
  });

  it('refuses an unknown or cross-org design id', async () => {
    mockDesignMembers();
    designs.getDesign.mockResolvedValue(null);
    roles.getEffectivePermissions.mockResolvedValue({
      role: 'editor',
      permissions: ['media:read', 'media:update'],
    });

    const { socket, closed } = connect({
      token: 'valid-token',
      room: 'design_missing-design',
    });
    socket.on('error', (): void => {});

    await expect(closed).resolves.toMatchObject({ code: 4003 });
    expect(designs.getDesign).toHaveBeenCalledWith(
      'org-1',
      'missing-design'
    );
    expect(gateway.getConnectedCount('org-1:design_missing-design')).toBe(0);
  });

  it('refuses a design room without media read permission', async () => {
    mockDesignMembers();
    designs.getDesign.mockResolvedValue({ id: 'design-1' });
    roles.getEffectivePermissions.mockResolvedValue({
      role: 'restricted',
      permissions: ['posts:read'],
    });

    const { socket, closed } = connect({
      token: 'valid-token',
      room: 'design_design-1',
    });
    socket.on('error', (): void => {});

    await expect(closed).resolves.toMatchObject({ code: 4003 });
    expect(gateway.getConnectedCount('org-1:design_design-1')).toBe(0);
  });

  it('does not broadcast a viewer update but does broadcast an editor update', async () => {
    mockDesignMembers();
    designs.getDesign.mockResolvedValue({ id: 'design-1' });
    roles.getEffectivePermissions.mockImplementation(
      (_orgId: string, userId: string) =>
        Promise.resolve({
          role: userId === 'user-viewer' ? 'viewer' : 'editor',
          permissions:
            userId === 'user-viewer'
              ? ['media:read']
              : ['media:read', 'media:update'],
        })
    );

    const editor = connect({ token: 'editor-token', room: 'design_design-1' });
    const viewer = connect({ token: 'viewer-token', room: 'design_design-1' });
    editor.socket.on('error', (): void => {});
    viewer.socket.on('error', (): void => {});
    await Promise.all([editor.firstMessage, viewer.firstMessage]);

    const editorMessages: Buffer[] = [];
    editor.socket.on('message', (data) =>
      editorMessages.push(Buffer.from(data as Buffer))
    );

    const viewerDoc = new Y.Doc();
    viewerDoc.getText('content').insert(0, 'viewer');
    viewer.socket.send(Y.encodeStateAsUpdate(viewerDoc));
    viewerDoc.destroy();

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(editorMessages).toHaveLength(0);
    const room = (gateway as any).rooms.get('org-1:design_design-1');
    expect(room.ydoc.getText('content').toString()).toBe('');

    const editorDoc = new Y.Doc();
    editorDoc.getText('content').insert(0, 'editor');
    const editorUpdate = Y.encodeStateAsUpdate(editorDoc);
    editorDoc.destroy();
    const viewerReceived = new Promise<Buffer>((resolve) =>
      viewer.socket.once('message', (data) =>
        resolve(Buffer.from(data as Buffer))
      )
    );
    editor.socket.send(editorUpdate);

    await expect(viewerReceived).resolves.toEqual(Buffer.from(editorUpdate));
    expect(room.ydoc.getText('content').toString()).toBe('editor');
    expect(editorMessages).toHaveLength(0);
    viewer.socket.close();
    editor.socket.close();
  });

  it('stops applying an editor update after the editor loses media:update', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    mockDesignMembers();
    designs.getDesign.mockResolvedValue({ id: 'design-1' });
    let permissions = ['media:read', 'media:update'];
    roles.getEffectivePermissions.mockImplementation(() =>
      Promise.resolve({ role: 'editor', permissions })
    );

    const editor = connect({ token: 'editor-token', room: 'design_design-1' });
    editor.socket.on('error', (): void => {});
    await editor.firstMessage;

    permissions = ['media:read'];
    await vi.advanceTimersByTimeAsync(60_000);

    const editorDoc = new Y.Doc();
    editorDoc.getText('content').insert(0, 'demoted');
    editor.socket.send(Y.encodeStateAsUpdate(editorDoc));
    editorDoc.destroy();

    await new Promise((resolve) => setTimeout(resolve, 50));
    const room = (gateway as any).rooms.get('org-1:design_design-1');
    expect(room.ydoc.getText('content').toString()).toBe('');
    editor.socket.close();
  });

  it('closes a design socket when the design disappears during re-authorization', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    mockDesignMembers();
    designs.getDesign.mockResolvedValue({ id: 'design-1' });
    roles.getEffectivePermissions.mockResolvedValue({
      role: 'editor',
      permissions: ['media:read', 'media:update'],
    });

    const { socket, closed, firstMessage } = connect({
      token: 'editor-token',
      room: 'design_design-1',
    });
    socket.on('error', (): void => {});
    await firstMessage;

    designs.getDesign.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(closed).resolves.toMatchObject({ code: 4003 });
  });

  it('drops updates sent by a revoked design socket while its close handshake is in flight', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    mockDesignMembers();
    designs.getDesign.mockResolvedValue({ id: 'design-1' });
    roles.getEffectivePermissions.mockResolvedValue({
      role: 'editor',
      permissions: ['media:read', 'media:update'],
    });

    const socket = await rawWebSocketUpgrade(
      port,
      '/collaboration?token=editor-token&room=design_design-1'
    );
    socket.on('error', (): void => {});
    await vi.waitFor(() =>
      expect(gateway.getConnectedCount('org-1:design_design-1')).toBe(1)
    );

    designs.getDesign.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(60_000);

    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'revoked');
    socket.write(maskedBinaryFrame(Buffer.from(Y.encodeStateAsUpdate(doc))));
    doc.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const room = (gateway as any).rooms.get('org-1:design_design-1');
    expect(room.ydoc.getText('content').toString()).toBe('');
    socket.destroy();
  });

  it('closes a design socket when its backing session is revoked after connect', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    mockDesignMembers();
    designs.getDesign.mockResolvedValue({ id: 'design-1' });
    roles.getEffectivePermissions.mockResolvedValue({
      role: 'editor',
      permissions: ['media:read', 'media:update'],
    });
    const activeSession = {
      id: 'session-1',
      userId: 'user-editor',
      revokedAt: null as Date | null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    };
    users.getSessionById.mockResolvedValue(activeSession);

    const { socket, closed, firstMessage } = connect({
      token: 'session-token',
      room: 'design_design-1',
    });
    socket.on('error', (): void => {});
    await firstMessage;
    expect(gateway.getConnectedCount('org-1:design_design-1')).toBe(1);

    users.getSessionById.mockResolvedValue({
      ...activeSession,
      revokedAt: new Date(),
    });
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(closed).resolves.toMatchObject({ code: 4002 });
  });

  it('closes a design socket when the account is deactivated after connect', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    mockDesignMembers();
    designs.getDesign.mockResolvedValue({ id: 'design-1' });
    roles.getEffectivePermissions.mockResolvedValue({
      role: 'editor',
      permissions: ['media:read', 'media:update'],
    });

    const { socket, closed, firstMessage } = connect({
      token: 'editor-token',
      room: 'design_design-1',
    });
    socket.on('error', (): void => {});
    await firstMessage;

    users.getUserById.mockResolvedValue(
      makeUser({ id: 'user-editor', activated: false })
    );
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(closed).resolves.toMatchObject({ code: 4002 });
  });

  it('drops updates sent by a session-revoked socket while its close handshake is in flight', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    mockDesignMembers();
    designs.getDesign.mockResolvedValue({ id: 'design-1' });
    roles.getEffectivePermissions.mockResolvedValue({
      role: 'editor',
      permissions: ['media:read', 'media:update'],
    });
    const activeSession = {
      id: 'session-1',
      userId: 'user-editor',
      revokedAt: null as Date | null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    };
    users.getSessionById.mockResolvedValue(activeSession);

    const socket = await rawWebSocketUpgrade(
      port,
      '/collaboration?token=session-token&room=design_design-1'
    );
    socket.on('error', (): void => {});
    await vi.waitFor(() =>
      expect(gateway.getConnectedCount('org-1:design_design-1')).toBe(1)
    );

    users.getSessionById.mockResolvedValue({
      ...activeSession,
      revokedAt: new Date(),
    });
    await vi.advanceTimersByTimeAsync(60_000);

    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'revoked');
    socket.write(maskedBinaryFrame(Buffer.from(Y.encodeStateAsUpdate(doc))));
    doc.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const room = (gateway as any).rooms.get('org-1:design_design-1');
    expect(room.ydoc.getText('content').toString()).toBe('');
    socket.destroy();
  });

  it('does not join a room when the client disconnects while authorization is pending', async () => {
    mockDesignMembers();
    roles.getEffectivePermissions.mockResolvedValue({
      role: 'editor',
      permissions: ['media:read', 'media:update'],
    });
    let resolveDesign!: (value: unknown) => void;
    designs.getDesign.mockReturnValue(
      new Promise((resolve) => {
        resolveDesign = resolve;
      })
    );

    const { socket, closed } = connect({
      token: 'valid-token',
      room: 'design_design-1',
    });
    socket.on('error', (): void => {});
    await vi.waitFor(() => expect(designs.getDesign).toHaveBeenCalled());

    socket.close();
    await closed;
    resolveDesign({ id: 'design-1' });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect((gateway as any).rooms.has('org-1:design_design-1')).toBe(false);
  });

  it('closes the socket when a message exceeds maxPayload', async () => {
    mockDesignMembers();
    const { socket, closed, firstMessage } = connect({
      token: 'valid-token',
      room: 'design_design-1',
    });
    await firstMessage;
    socket.send(Buffer.alloc(MAX_PAYLOAD_BYTES + 1));

    await expect(closed).resolves.toMatchObject({ code: 1009 });
  });

  it('accepts and broadcasts a valid design larger than the old 2 MiB frame cap', async () => {
    mockDesignMembers();
    const sender = connect({ token: 'valid-token', room: 'design_design-1' });
    const peer = connect({ token: 'valid-token', room: 'design_design-1' });
    sender.socket.on('error', (): void => {});
    peer.socket.on('error', (): void => {});
    await Promise.all([sender.firstMessage, peer.firstMessage]);

    const sources = Array.from({ length: 10 }, () =>
      `data:image/png;base64,${'a'.repeat(262_000)}`
    );
    const data = JSON.stringify({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'output-1',
          width: 1080,
          height: 1080,
          children: sources.map((src, index) => ({
            id: `element-${index}`,
            type: 'image',
            src,
          })),
        },
      ],
    });
    const probe = new Y.Doc();
    probe.getMap('doc').set('data', data);
    const update = Y.encodeStateAsUpdate(probe);
    probe.destroy();

    expect(update.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    expect(update.byteLength).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);

    const peerReceived = new Promise<Buffer>((resolve) =>
      peer.socket.once('message', (message) =>
        resolve(Buffer.from(message as Buffer))
      )
    );
    sender.socket.send(update);

    const received = await peerReceived;
    expect(received.equals(Buffer.from(update))).toBe(true);
    const room = (gateway as any).rooms.get('org-1:design_design-1');
    expect(room.ydoc.getMap('doc').get('data')).toBe(data);
    sender.socket.close();
    peer.socket.close();
  });

  it('rejects an update that would exceed the total document size', async () => {
    mockDesignMembers();
    const { socket, closed, firstMessage } = connect({
      token: 'valid-token',
      room: 'design_design-1',
    });
    await firstMessage;

    const chunkSize = Math.floor(MAX_DOCUMENT_BYTES / 3);
    for (let index = 0; index < 3; index++) {
      const updateDoc = new Y.Doc();
      updateDoc.getText('content').insert(0, 'x'.repeat(chunkSize));
      const update = Y.encodeStateAsUpdate(updateDoc);
      expect(update.byteLength).toBeLessThan(MAX_PAYLOAD_BYTES);
      socket.send(update);
      updateDoc.destroy();
    }

    await expect(closed).resolves.toMatchObject({ code: 1009 });
    const room = (gateway as any).rooms.get('org-1:design_design-1');
    expect(room.ydoc.getText('content').toString()).toHaveLength(chunkSize * 2);
    expect(Y.encodeStateAsUpdate(room.ydoc).byteLength).toBeLessThanOrEqual(
      MAX_DOCUMENT_BYTES
    );
  });

  it('caps the number of rooms retained for an organization', async () => {
    mockDesignMembers();
    const sockets: WebSocket[] = [];
    for (let index = 0; index < MAX_ROOMS_PER_ORG; index++) {
      const connection = connect({
        token: 'valid-token',
        room: `design_design-${index}`,
      });
      sockets.push(connection.socket);
      await connection.firstMessage;
    }

    const excess = connect({
      token: 'valid-token',
      room: 'design_design-overflow',
    });
    sockets.push(excess.socket);

    await expect(excess.closed).resolves.toMatchObject({ code: 4004 });
    expect((gateway as any).rooms.size).toBe(MAX_ROOMS_PER_ORG);
    sockets.forEach((socket) => socket.close());
  });

  it('evicts an empty room instead of refusing a new room at the cap', async () => {
    mockDesignMembers();
    const sockets: WebSocket[] = [];
    for (let index = 0; index < MAX_ROOMS_PER_ORG; index++) {
      const connection = connect({
        token: 'valid-token',
        room: `design_design-${index}`,
      });
      sockets.push(connection.socket);
      await connection.firstMessage;
    }

    await Promise.all(
      sockets.map(
        (socket) =>
          new Promise<void>((resolve) => {
            socket.once('close', () => resolve());
            socket.close();
          })
      )
    );
    await vi.waitFor(() => {
      const rooms = (gateway as any).rooms as Map<
        string,
        { clients: Set<unknown> }
      >;
      expect(
        Array.from(rooms.values()).every((room) => room.clients.size === 0)
      ).toBe(true);
    });

    const replacement = connect({
      token: 'valid-token',
      room: 'design_design-replacement',
    });
    await replacement.firstMessage;

    expect(gateway.getConnectedCount('org-1:design_design-replacement')).toBe(1);
    expect((gateway as any).rooms.size).toBe(MAX_ROOMS_PER_ORG);
    replacement.socket.close();
  });

  it('caps the number of connections in a room', async () => {
    mockDesignMembers();
    const sockets: WebSocket[] = [];
    for (let index = 0; index < MAX_CONNECTIONS_PER_ROOM; index++) {
      const connection = connect({
        token: 'valid-token',
        room: 'design_design-1',
      });
      sockets.push(connection.socket);
      await connection.firstMessage;
    }

    const excess = connect({
      token: 'valid-token',
      room: 'design_design-1',
    });
    sockets.push(excess.socket);

    await expect(excess.closed).resolves.toMatchObject({ code: 4005 });
    expect(gateway.getConnectedCount('org-1:design_design-1')).toBe(
      MAX_CONNECTIONS_PER_ROOM
    );
  });

  it('does not create a room when handed an already-closed socket', () => {
    const closedSocket = {
      readyState: WebSocket.CLOSED,
      send: vi.fn(),
      on: vi.fn(),
    } as unknown as WebSocket;

    (gateway as any)._handleConnection(
      closedSocket,
      new URL('http://localhost/collaboration?room=design'),
      { userId: 'user-1', orgId: 'org-1', isSuperAdmin: false },
      true,
      [],
      {
        token: 'valid-token',
        req: { headers: {} } as unknown as http.IncomingMessage,
        cookies: {},
      }
    );

    expect((gateway as any).rooms.size).toBe(0);
    expect(closedSocket.send).not.toHaveBeenCalled();
    expect(closedSocket.on).not.toHaveBeenCalled();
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
