import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProviderMetadata } from '@postmill-ai/provider-kernel';
import { DefaultsResolutionService } from './defaults-resolution.service';
import { MediaDefaultsService } from './media-defaults.service';

const redisMocks = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  keys: vi.fn(),
  del: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: redisMocks,
}));

// The same source-of-truth metadata the kernel registers. Loading it through the
// glob keeps this regression test honest when a provider's declaration changes.
const metadataModules = import.meta.glob<{ metadata: ProviderMetadata }>(
  '../../../../providers/*/src/v1/metadata.ts',
  { eager: true },
);
const metadataById = new Map(
  Object.values(metadataModules).map((module) => [module.metadata.id, module.metadata]),
);

// These adapters receive a generic `sourceUrl` but cannot map it into their
// generation request, so they must not advertise image-to-image. Listing them
// once here keeps the catalog, metadata, and stale-default assertions aligned.
const REJECTING_IMAGE_TO_IMAGE = [
  'deepinfra',
  'fireworks',
  'gateway',
  'ideogram',
  'siliconflow',
  'togetherai',
  'xai',
];

const orgId = 'org-1';

function makeKernel() {
  return {
    getMetadata: vi.fn((_domain: string, providerId: string) => metadataById.get(providerId)),
    get: vi.fn(() => ({
      manifest: { status: 'active', version: 'v1' },
      create: () => ({}),
    })),
    latestActive: vi.fn(),
  };
}

function makeRepository(row: Record<string, unknown> | null = null) {
  return {
    get: vi.fn().mockResolvedValue(row),
    getAll: vi.fn().mockResolvedValue([]),
    upsert: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn(),
  };
}

function makeAiSettings() {
  return {
    getProviders: vi.fn().mockResolvedValue([]),
    getActiveProvider: vi.fn(),
    getByIdentifier: vi.fn().mockResolvedValue(null),
  };
}

function makeMediaSettings(identifiers: string[]) {
  return {
    getProviders: vi.fn().mockResolvedValue(
      identifiers.map((identifier) => ({
        identifier,
        enabled: true,
        isConfigured: true,
        version: 'v1',
        hasExplicitRow: true,
      })),
    ),
    getConfigForProvider: vi.fn().mockResolvedValue(null),
  };
}

const runtimeContextFactory = {
  build: vi.fn().mockReturnValue({}),
};

describe('image-to-image defaults after rejecting source-less providers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    redisMocks.get.mockResolvedValue(null);
    redisMocks.set.mockResolvedValue('OK');
    redisMocks.keys.mockResolvedValue([]);
    redisMocks.del.mockResolvedValue(0);
  });

  describe.each(REJECTING_IMAGE_TO_IMAGE)('%s metadata', (providerId) => {
    it('no longer declares image-to-image', () => {
      const metadata = metadataById.get(providerId);
      expect(metadata, `${providerId} metadata is registered`).toBeDefined();
      expect(metadata?.mediaCategories ?? []).not.toContain('image-to-image');
      expect(Object.keys(metadata?.modelHints ?? {})).not.toContain('image-to-image');
    });
  });

  it('excludes those providers from the image-to-image defaults catalog', async () => {
    const kernel = makeKernel();
    const mediaSettings = makeMediaSettings([...REJECTING_IMAGE_TO_IMAGE, 'replicate']);
    const resolution = new DefaultsResolutionService(
      makeRepository() as any,
      makeAiSettings() as any,
      mediaSettings as any,
      kernel as any,
      runtimeContextFactory as any,
    );
    const service = new MediaDefaultsService(
      resolution,
      makeRepository() as any,
      { validate: (_domain: any, _category: any, settings: any) => settings } as any,
      kernel as any,
      mediaSettings as any,
      runtimeContextFactory as any,
    );

    const catalog = await service.getMediaDefaultsCatalog(orgId, 'image-to-image');
    const providerIds = [...new Set(catalog.options.map((option) => option.providerId))];

    expect(providerIds).toEqual(['replicate']);
    for (const providerId of REJECTING_IMAGE_TO_IMAGE) {
      expect(providerIds).not.toContain(providerId);
    }
  });

  describe.each(REJECTING_IMAGE_TO_IMAGE)('a saved %s image-to-image default', (providerId) => {
    it('resolves to auto-selection instead of the stale provider', async () => {
      const repository = makeRepository({
        providerId,
        version: 'v1',
        model: 'some-saved-model',
        settings: null,
      });
      const resolution = new DefaultsResolutionService(
        repository as any,
        makeAiSettings() as any,
        makeMediaSettings([...REJECTING_IMAGE_TO_IMAGE, 'replicate']) as any,
        makeKernel() as any,
        runtimeContextFactory as any,
      );

      const resolved = await resolution.resolve('media', 'image-to-image', orgId);

      expect(resolved?.source).toBe('auto');
      expect(resolved?.providerId).toBe('replicate');
      expect(resolved?.providerId).not.toBe(providerId);
    });
  });
});
