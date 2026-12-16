import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import * as net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { AuthContextResolver } from '@postmill-ai/nestjs-libraries/auth/auth-context.resolver';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { CollaborationGateway } from './collaboration.gateway';

const FRONTEND_ORIGIN = 'https://app.example.com';
const ORIGINAL_ENV = { ...process.env };

const UPGRADE_REQUEST =
  'Upgrade: websocket\r\n' +
  'Connection: Upgrade\r\n' +
  'Sec-WebSocket-Key: x3JJHMbDL1EzLkh9GBhXDw==\r\n' +
  'Sec-WebSocket-Version: 13\r\n' +
  `Origin: ${FRONTEND_ORIGIN}\r\n\r\n`;

/**
 * Sends a raw WebSocket upgrade with a caller-controlled Host header. The Host
 * value is client input: it may be malformed or absent, and must never be able
 * to take the process down while the gateway parses the handshake URL.
 */
function rawUpgrade(
  port: number,
  hostLine: string,
  path = '/collaboration?room=raw'
): Promise<{ socket: net.Socket; statusLine: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let response = '';
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => {
      response += chunk;
      if (response.includes('\r\n\r\n')) {
        socket.removeAllListeners('data');
        resolve({ socket, statusLine: response.split('\r\n')[0] });
      }
    });
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.write(`GET ${path} HTTP/1.1\r\n${hostLine}${UPGRADE_REQUEST}`);
    });
  });
}

function connectClient(port: number, room: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(
      `ws://127.0.0.1:${port}/collaboration?room=${room}&token=test-token`,
      {
        headers: { origin: FRONTEND_ORIGIN },
      }
    );
    client.once('message', () => resolve(client));
    client.once('error', reject);
  });
}

describe('CollaborationGateway Host header handling', () => {
  let server: http.Server;
  let gateway: CollaborationGateway;
  let port: number;
  let resolve: ReturnType<typeof vi.fn>;
  let designs: { getDesign: ReturnType<typeof vi.fn> };
  let roles: { getEffectivePermissions: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    process.env.FRONTEND_URL = FRONTEND_ORIGIN;
    delete process.env.MAIN_URL;
    resolve = vi.fn().mockResolvedValue({
      ok: true,
      context: {
        user: { id: 'user-1' },
        org: { id: 'org-1' },
        isSuperAdmin: false,
      },
    });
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
      { resolve } as unknown as AuthContextResolver,
      designs as unknown as DesignService,
      roles as unknown as RolesService
    );
    server = http.createServer();
    gateway.initialize(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await gateway.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const rooms = (gateway as unknown as { rooms: Map<string, any> }).rooms;
    for (const room of rooms.values()) {
      if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
      room.ydoc.destroy();
    }
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it.each([
    ['an invalid Host value', 'Host: a b\r\n'],
    ['an empty Host value', 'Host: \r\n'],
    ['a missing Host header', ''],
  ])('survives %s and keeps accepting collaboration connections', async (_label, hostLine) => {
    const { socket: raw, statusLine } = await rawUpgrade(port, hostLine);
    // The Host value is ignored for routing and parsing; the handshake reaches
    // the normal connection handler instead of throwing after the 101 upgrade.
    expect(statusLine).toContain('101 Switching Protocols');
    raw.destroy();

    // The invalid handshake must not throw after the 101 upgrade. A valid
    // collaboration client still has to be able to join a room afterwards.
    const client = await connectClient(port, `design_valid`);
    expect(gateway.getConnectedCount('org-1:design_valid')).toBe(1);
    client.terminate();
  });

  it('keeps the path and query string when the Host header is unusable', async () => {
    const { socket: raw, statusLine } = await rawUpgrade(
      port,
      'Host: a b\r\n',
      '/collaboration?room=design_raw&token=token-from-query'
    );
    expect(statusLine).toContain('101 Switching Protocols');
    await vi.waitFor(() =>
      expect(resolve).toHaveBeenCalledWith(
        expect.objectContaining({ jwt: 'token-from-query' })
      )
    );
    await vi.waitFor(() =>
      expect(gateway.getConnectedCount('org-1:design_raw')).toBe(1)
    );
    raw.destroy();
  });
});
