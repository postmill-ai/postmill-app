import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../../../../');
const read = (relativePath: string) =>
  readFileSync(resolve(root, relativePath), 'utf8').replace(/^\s*#.*$/gm, '');

describe.each(['docker/nginx.conf', 'docker/nginx.prod.conf'])(
  '%s',
  (relativePath) => {
    const source = read(relativePath);

    it('forwards WebSocket upgrades on the /api/ route', () => {
      const block = source.match(/location \/api\/\s*\{([^}]*)\}/)?.[1];

      expect(block).toBeDefined();
      expect(block).toContain('proxy_http_version 1.1;');
      expect(block).toContain('proxy_set_header Upgrade $http_upgrade;');
      expect(block).toContain(
        'proxy_set_header Connection $connection_upgrade;'
      );
    });

    it('keeps idle collaboration sockets alive past the nginx default', () => {
      const block = source.match(/location \/api\/\s*\{([^}]*)\}/)?.[1];

      expect(block).toContain('proxy_read_timeout 3600s;');
    });

    it('defines the connection-upgrade map in the http block', () => {
      expect(source).toContain('map $http_upgrade $connection_upgrade {');
    });
  }
);

describe('docs/operations-guide/docker.md', () => {
  it('documents WebSocket upgrades for the TLS reverse-proxy example', () => {
    const source = readFileSync(
      resolve(root, 'docs/operations-guide/docker.md'),
      'utf8'
    );
    const example = source
      .split('```nginx')
      .map((chunk) => chunk.split('```')[0])
      .find((chunk) => chunk.includes('server_name postmill.example.com;'));

    expect(example).toBeDefined();
    expect(example).toContain('proxy_http_version 1.1;');
    expect(example).toContain('client_max_body_size 2G;');
    expect(example).toContain('proxy_set_header Upgrade $http_upgrade;');
    expect(example).toContain(
      'proxy_set_header Connection $connection_upgrade;'
    );
    expect(example).toContain('proxy_read_timeout 3600s;');
  });
});
