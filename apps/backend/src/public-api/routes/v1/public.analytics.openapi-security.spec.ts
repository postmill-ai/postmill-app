import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';

// Guards the committed public contract, not just the decorators: every analytics
// operation is behind PublicAuthMiddleware, so generated clients must see the
// API-key/OAuth schemes instead of defaulting to unauthenticated calls.
const OPENAPI_PATH = fileURLToPath(
  new URL('../../../../../../openapi.yml', import.meta.url),
);

interface Operation {
  method: string;
  path: string;
  security?: unknown;
}

function analyticsOperations(): Operation[] {
  const document = YAML.parse(readFileSync(OPENAPI_PATH, 'utf8'));
  const operations: Operation[] = [];

  for (const [path, item] of Object.entries<any>(document.paths ?? {})) {
    if (!path.startsWith('/public/v1/analytics')) continue;
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      if (item?.[method]) {
        operations.push({ method, path, security: item[method].security });
      }
    }
  }

  return operations;
}

describe('public analytics OpenAPI security', () => {
  it('documents every operation with the API-key and bearer schemes', () => {
    const operations = analyticsOperations();

    expect(operations.length).toBeGreaterThan(0);
    for (const operation of operations) {
      expect(
        operation.security,
        `${operation.method.toUpperCase()} ${operation.path}`,
      ).toEqual(expect.arrayContaining([{ 'api-key': [] }, { bearer: [] }]));
    }
  });
});
