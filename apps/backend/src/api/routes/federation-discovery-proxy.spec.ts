import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';

const configurations = [
  ['docker/nginx.prod.conf', 'http://127.0.0.1:3000'],
  ['docker/nginx.conf', 'http://localhost:3000'],
] as const;

describe.each(configurations)('%s', (relativePath, upstream) => {
  const source = readFileSync(
    resolve(__dirname, '../../../../../', relativePath),
    'utf8'
  ).replace(/^\s*#.*$/gm, '');

  it('routes same-host federation discovery directly to NestJS', () => {
    const block = source.match(
      /location = \/\.well-known\/postmill-identity\s*\{([^}]*)\}/
    )?.[1];

    expect(block).toBeDefined();
    expect(block).toContain(`proxy_pass ${upstream};`);
    expect(block).toContain('proxy_set_header Host $host;');
    expect(block).toContain('proxy_set_header X-Forwarded-Proto $scheme;');
  });
});
