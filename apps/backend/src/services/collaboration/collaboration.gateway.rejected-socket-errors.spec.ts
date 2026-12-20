import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'crypto';
import * as http from 'http';
import * as net from 'net';
import { WebSocket } from 'ws';
import { AuthContextResolver } from '@postmill-ai/nestjs-libraries/auth/auth-context.resolver';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { CollaborationGateway } from './collaboration.gateway';

interface Harness {
  gateway: CollaborationGateway;
  port: number;
  close(): Promise<void>;
}

interface RawClient {
  socket: net.Socket;
  statusLine: string;
}

const FRONTEND_ORIGIN = 'https://app.example.com';
const ORIGINAL_ENV = { ...process.env };
// FIN + text opcode, length 2, "hi" — client frames must be masked (RFC 6455 §5.1).
const UNMASKED_TEXT_FRAME = Buffer.from([0x81, 0x02, 0x68, 0x69]);

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await wait(25);
  }
  throw new Error('condition was not met before the timeout');
}

function validContext() {
  const user = { id: 'user-1' };
  const org = { id: 'org-1' };
  return {
    ok: true as const,
    context: {
      user,
      actor: user,
      org,
      isSuperAdmin: false,
      roleKey: 'member',
      impersonated: false,
    },
  };
}

async function createHarness(
  resolveAuth: (token: string) => Promise<unknown>,
  options: { designExists?: boolean } = {}
): Promise<Harness> {
  process.env.FRONTEND_URL = FRONTEND_ORIGIN;
  delete process.env.MAIN_URL;

  const authContext = {
    resolve: ({ jwt }: { jwt: string }) => resolveAuth(jwt),
  } as unknown as AuthContextResolver;
  const designService = {
    getDesign: vi.fn(async (_orgId: string, id: string) =>
      options.designExists === false ? null : { id }
    ),
  } as unknown as DesignService;
  const rolesService = {
    getEffectivePermissions: vi.fn(async () => ({
      role: 'editor',
      permissions: ['media:read', 'media:update'],
    })),
  } as unknown as RolesService;

  const gateway = new CollaborationGateway(authContext, designService, rolesService);
  const server = http.createServer();
  gateway.initialize(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

  return {
    gateway,
    port: (server.address() as net.AddressInfo).port,
    async close() {
      await gateway.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function rawUpgrade(
  port: number,
  path: string,
  origin: string | null = FRONTEND_ORIGIN
): Promise<RawClient> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const key = crypto.randomBytes(16).toString('base64');
      const originHeader = origin === null ? '' : `Origin: ${origin}\r\n`;
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n' +
          originHeader +
          '\r\n'
      );
    });

    let response = '';
    const onData = (chunk: Buffer) => {
      response += chunk.toString('latin1');
      if (!response.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      const statusLine = response.split('\r\n')[0];
      if (statusLine.startsWith('HTTP/1.1 101')) {
        resolve({ socket, statusLine });
      } else {
        reject(new Error(`upgrade failed: ${statusLine}`));
      }
    };

    socket.on('data', onData);
    socket.on('error', reject);
  });
}

function captureUncaught(): { errors: Error[]; dispose(): void } {
  const errors: Error[] = [];
  const handler = (err: Error) => errors.push(err);
  process.on('uncaughtException', handler);
  return {
    errors,
    dispose: () => process.off('uncaughtException', handler),
  };
}

async function openClient(port: number, token: string): Promise<WebSocket> {
  const client = new WebSocket(
    `ws://127.0.0.1:${port}/collaboration?token=${token}&room=design_design-1`,
    { headers: { origin: FRONTEND_ORIGIN } }
  );
  await new Promise<void>((resolve, reject) => {
    client.once('open', () => resolve());
    client.once('error', reject);
  });
  return client;
}

describe('CollaborationGateway recovery from protocol errors on rejected sockets', () => {
  let harness: Harness | null = null;
  let uncaught: ReturnType<typeof captureUncaught> | null = null;
  const sockets: net.Socket[] = [];
  const clients: WebSocket[] = [];

  afterEach(async () => {
    uncaught?.dispose();
    uncaught = null;
    for (const socket of sockets) socket.destroy();
    sockets.length = 0;
    for (const client of clients) client.terminate();
    clients.length = 0;
    if (harness) {
      const rooms = (harness.gateway as unknown as {
        rooms: Map<string, { cleanupTimer?: ReturnType<typeof setTimeout>; ydoc?: { destroy(): void } }>;
      }).rooms;
      for (const room of rooms.values()) {
        if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
        room.ydoc?.destroy();
      }
      rooms.clear();
    }
    await harness?.close();
    harness = null;
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it('handles an unmasked frame after the 4003 invalid-origin rejection without an uncaught error', async () => {
    harness = await createHarness(async () => validContext());
    const warn = vi.spyOn(Logger.prototype, 'warn');
    uncaught = captureUncaught();

    const raw = await rawUpgrade(
      harness.port,
      '/collaboration?token=good&room=design_design-1',
      'https://attacker.example.com'
    );
    sockets.push(raw.socket);
    raw.socket.write(UNMASKED_TEXT_FRAME);
    await wait(300);

    expect(uncaught.errors).toEqual([]);
    expect(
      warn.mock.calls.some((call) => String(call[0]).includes('Socket error'))
    ).toBe(true);
  });

  it('handles an unmasked frame after the 4001 unauthenticated rejection without an uncaught error', async () => {
    harness = await createHarness(async (token) =>
      token === 'good' ? validContext() : { ok: false, reason: 'invalid_jwt' }
    );
    const warn = vi.spyOn(Logger.prototype, 'warn');
    uncaught = captureUncaught();

    const raw = await rawUpgrade(harness.port, '/collaboration?room=design_design-1');
    sockets.push(raw.socket);
    raw.socket.write(UNMASKED_TEXT_FRAME);
    await wait(300);

    expect(uncaught.errors).toEqual([]);
    expect(
      warn.mock.calls.some((call) => String(call[0]).includes('Socket error'))
    ).toBe(true);

    // The backend must still be serving: a valid handshake joins and gets room state.
    const client = await openClient(harness.port, 'good');
    clients.push(client);
    await waitFor(() => harness!.gateway.getConnectedCount('org-1:design_design-1') === 1);
  });

  it('handles an unmasked frame after the 4002 invalid-token rejection without an uncaught error', async () => {
    harness = await createHarness(async () => ({ ok: false, reason: 'invalid_jwt' }));
    const warn = vi.spyOn(Logger.prototype, 'warn');
    uncaught = captureUncaught();

    const raw = await rawUpgrade(
      harness.port,
      '/collaboration?token=bad&room=design_design-1'
    );
    sockets.push(raw.socket);
    raw.socket.write(UNMASKED_TEXT_FRAME);
    await wait(300);

    expect(uncaught.errors).toEqual([]);
    expect(
      warn.mock.calls.some((call) => String(call[0]).includes('Socket error'))
    ).toBe(true);
  });

  it('handles an unmasked frame when token authentication rejects without an uncaught error', async () => {
    harness = await createHarness(async () => {
      throw new Error('lookup failed');
    });
    const warn = vi.spyOn(Logger.prototype, 'warn');
    uncaught = captureUncaught();

    const raw = await rawUpgrade(
      harness.port,
      '/collaboration?token=bad&room=design_design-1'
    );
    sockets.push(raw.socket);
    raw.socket.write(UNMASKED_TEXT_FRAME);
    await wait(300);

    expect(uncaught.errors).toEqual([]);
    expect(
      warn.mock.calls.some((call) => String(call[0]).includes('Socket error'))
    ).toBe(true);
  });

  it('handles an unmasked frame after the 4003 design-access rejection without an uncaught error', async () => {
    harness = await createHarness(async () => validContext(), { designExists: false });
    const warn = vi.spyOn(Logger.prototype, 'warn');
    uncaught = captureUncaught();

    const raw = await rawUpgrade(
      harness.port,
      '/collaboration?token=good&room=design_missing'
    );
    sockets.push(raw.socket);
    raw.socket.write(UNMASKED_TEXT_FRAME);
    await wait(300);

    expect(uncaught.errors).toEqual([]);
    expect(
      warn.mock.calls.some((call) => String(call[0]).includes('Socket error'))
    ).toBe(true);
  });
});
