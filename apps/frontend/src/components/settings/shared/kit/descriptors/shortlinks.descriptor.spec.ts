import { describe, expect, it } from 'vitest';
import { shortlinksDescriptor } from './shortlinks.descriptor';

describe('shortlinksDescriptor custom domain updates', () => {
  it('preserves an explicitly cleared domain when editing an existing config', () => {
    const meta = { customDomain: 'links.example.com' } as any;
    const seeded = shortlinksDescriptor.form.seedState!(meta);

    const body = shortlinksDescriptor.form.buildBody(
      {
        name: 'Existing account',
        credentials: { apiKey: 'secret' },
        version: 'v1',
        extra: { ...seeded.extra, customDomain: '' },
      },
      meta
    );

    expect(body.customDomain).toBe('');
  });
});
