import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'crypto';
import * as http from 'http';
import * as net from 'net';
import { CollaborationGateway } from './collaboration.gateway';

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
    const socket = net.connect(port, '127.0.0.1', () => {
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
  const sockets = new Set<net.Socket>();

  beforeEach(async () => {
    server = http.createServer();
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    gateway = new CollaborationGateway();
    gateway.initialize(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as net.AddressInfo).port;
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
