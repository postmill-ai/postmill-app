import { describe, expect, it } from 'vitest';
import type { ProviderFormState } from '../provider-surface.types';
import { shortlinksDescriptor } from './shortlinks.descriptor';

type ShortlinkProviderInfo = Parameters<NonNullable<typeof shortlinksDescriptor.form.seedState>>[0];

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

const state = (overrides: Partial<ProviderFormState> = {}): ProviderFormState => ({
  name: '',
  credentials: {},
  version: undefined,
  extra: {},
  ...overrides,
});

describe('shortlinks descriptor buildBody', () => {
  const buildBody = (overrides: Partial<ProviderFormState> = {}) =>
    shortlinksDescriptor.form.buildBody(state(overrides), {} as any);

  it('sends only the credential fields the user touched', () => {
    expect(buildBody({ credentials: { secretKey: 'rotated' } }).credentials).toEqual({
      secretKey: 'rotated',
    });
  });

  it('omits the credentials map when every touched field is blank', () => {
    expect(buildBody({ credentials: { secretKey: '' } }).credentials).toBeUndefined();
  });

  it('omits the credentials map entirely when nothing was touched', () => {
    expect(buildBody().credentials).toBeUndefined();
  });

  it('sends only the touched OAuth client key so the sibling stays stored', () => {
    expect(buildBody({ extra: { clientId: 'new-client' } }).extraConfig).toEqual({
      clientId: 'new-client',
    });
  });

  it('does not send a blank OAuth client key', () => {
    expect(buildBody({ extra: { clientSecret: '' } }).extraConfig).toBeUndefined();
  });

  it('omits extraConfig when no OAuth client key was touched', () => {
    expect(buildBody({ extra: { customDomain: 'links.example' } }).extraConfig).toBeUndefined();
  });

  it('preserves the stored custom domain when the field was not seeded or touched', () => {
    const body = buildBody();
    expect(body).not.toHaveProperty('customDomain');
  });

  it('forwards an explicitly cleared custom domain so it can be removed', () => {
    expect(
      buildBody({ extra: { customDomain: '' } }).customDomain,
    ).toBe('');
  });

  it('seeds only the non-secret custom domain when editing', () => {
    expect(shortlinksDescriptor.form.seedState?.({ customDomain: 'links.example' } as ShortlinkProviderInfo)).toEqual({
      extra: { customDomain: 'links.example' },
    });
    expect(shortlinksDescriptor.form.seedState?.({ customDomain: '' } as ShortlinkProviderInfo)).toEqual({});
  });
});
