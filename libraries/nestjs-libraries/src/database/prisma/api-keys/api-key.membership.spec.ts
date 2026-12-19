import { describe, expect, it } from 'vitest';
import { resolveApiKeyRole } from './api-key.membership';

const key = (organizations: unknown[]) =>
  ({ organizationId: 'org-1', user: { organizations } }) as never;

describe('resolveApiKeyRole', () => {
  it('returns the role of an enabled membership in the key org', () => {
    expect(
      resolveApiKeyRole(
        key([
          {
            organizationId: 'org-1',
            disabled: false,
            roleRef: { key: 'admin' },
          },
        ]),
      ),
    ).toBe('admin');
  });

  it('maps a roleless enabled membership to member', () => {
    expect(
      resolveApiKeyRole(key([{ organizationId: 'org-1', disabled: false }])),
    ).toBe('member');
  });

  it('returns null for a disabled membership', () => {
    expect(
      resolveApiKeyRole(
        key([
          {
            organizationId: 'org-1',
            disabled: true,
            roleRef: { key: 'admin' },
          },
        ]),
      ),
    ).toBeNull();
  });

  it('returns null when the membership was removed', () => {
    expect(resolveApiKeyRole(key([]))).toBeNull();
  });

  it('ignores a membership in another organization', () => {
    expect(
      resolveApiKeyRole(
        key([
          {
            organizationId: 'org-2',
            disabled: false,
            roleRef: { key: 'owner' },
          },
        ]),
      ),
    ).toBeNull();
  });
});
