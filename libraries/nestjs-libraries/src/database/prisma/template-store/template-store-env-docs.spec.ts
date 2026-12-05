import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../../../../');
const envExample = readFileSync(path.join(repoRoot, '.env.example'), 'utf8');
const configurationDoc = readFileSync(
  path.join(repoRoot, 'docs/operations-guide/configuration.md'),
  'utf8'
);

describe('template store docs: events-off inline upload path removed', () => {
  it('does not document the removed TEMPLATE_STORE_INLINE_UPLOAD_TIMEOUT_MS variable', () => {
    expect(envExample).not.toContain('TEMPLATE_STORE_INLINE_UPLOAD_TIMEOUT_MS');
    expect(configurationDoc).not.toContain('TEMPLATE_STORE_INLINE_UPLOAD_TIMEOUT_MS');
  });

  it('keeps the upload timeout event-driven', () => {
    expect(envExample).toMatch(
      /TEMPLATE_STORE_UPLOAD_TIMEOUT_MS=1800000\s+# Event-driven upload deadline/
    );
    expect(configurationDoc).toContain('event-driven upload deadline');
  });

  it('states that selling requires a reachable Inngest event API', () => {
    expect(envExample).toContain('Selling requires a reachable Inngest event API');
    expect(configurationDoc).toContain('Selling requires a reachable Inngest event API');
  });
});
