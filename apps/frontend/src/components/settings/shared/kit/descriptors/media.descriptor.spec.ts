import { describe, expect, it, vi } from 'vitest';
import type { ProviderRow, SurfaceFetch } from '../provider-surface.types';
import { mediaDescriptor } from './media.descriptor';

type MediaProviderRow = Parameters<NonNullable<typeof mediaDescriptor.getProviderHref>>[0];

const hrefFor = (identifier: string) =>
  mediaDescriptor.getProviderHref?.({ identifier } as MediaProviderRow);

const response = (body: unknown, ok = true) =>
  ({ ok, json: () => Promise.resolve(body) }) as Response;

const catalog = [
  {
    identifier: 'openai',
    name: 'OpenAI',
    capabilities: { image: true },
  },
];

describe('media settings studio links', () => {
  it('opens canonical fal.ai and direct Kling AI studios', () => {
    expect(hrefFor('fal')).toBe('/media/fal');
    expect(hrefFor('kling')).toBe('/media/kling-ai');
  });

  it('keeps the Google route override', () => {
    expect(hrefFor('google')).toBe('/media/google-ai');
  });
});

describe('media descriptor config loading', () => {
  it('rejects when the config request fails so real provider state is not replaced by fallbacks', async () => {
    const fetch = vi.fn(async (url: string) =>
      url === '/settings/media/providers'
        ? response(catalog)
        : response({ message: 'config unavailable' }, false),
    );

    await expect(
      mediaDescriptor.load(fetch as unknown as SurfaceFetch),
    ).rejects.toThrow('Failed to load media configuration');
  });

  it('merges the config response when both requests succeed', async () => {
    const fetch = vi.fn(async (url: string) =>
      url === '/settings/media/providers'
        ? response(catalog)
        : response({
            providers: [
              {
                identifier: 'openai',
                isConfigured: true,
                enabled: true,
                isActive: true,
                version: 'v2',
              },
            ],
          }),
    );

    const { rows } = await mediaDescriptor.load(fetch as unknown as SurfaceFetch);
    expect(rows[0]).toMatchObject({
      identifier: 'openai',
      isConfigured: true,
      enabled: true,
      isPrimary: true,
      version: 'v2',
    });
  });
});
