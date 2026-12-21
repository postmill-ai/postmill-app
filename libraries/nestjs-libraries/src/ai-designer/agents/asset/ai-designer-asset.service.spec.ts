import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { HttpException } from '@nestjs/common';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { AiDesignerAssetService } from './ai-designer-asset.service';
import { DefaultNotConfiguredError } from '../../../ai/defaults/defaults.errors';
import { BudgetExceeded } from '../../../ai/governance/errors';
import { ProviderUpstreamError } from '@postmill-ai/provider-kernel';

// Icon needs resolve through the shared Iconify resolver (network) — mocked
// so the icon-kind tests stay hermetic.
vi.mock('../../../media/designer-doc/icon-resolver', () => ({
  resolveIconifyIcon: vi.fn(async (name: string) =>
    name === 'mdi:pizza'
      ? { body: '<path d="M2 2h20"/>', viewBox: '0 0 24 24' }
      : null
  ),
}));

const ORG_ID = 'org-1';

const makeService = () => {
  const aiDefaults = {
    textToImage: vi.fn().mockResolvedValue('https://example.com/img.png'),
  };
  const fileService = {
    getFileByPath: vi.fn().mockResolvedValue(null),
    importFromUrl: vi.fn().mockResolvedValue({ id: 'file-1', path: '/file-1.png' }),
    saveGeneratedMedia: vi.fn().mockResolvedValue({ id: 'file-1', path: '/file-1.png' }),
  };
  const adapter = {
    writeBuffer: vi.fn().mockResolvedValue('/fallback.png'),
    removeFile: vi.fn().mockResolvedValue(undefined),
  };
  const storageService = {
    getLocalAdapterForOrg: vi.fn().mockResolvedValue(adapter),
    assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    hasHostedStorageHeadroom: vi.fn().mockResolvedValue(true),
  };
  const stockMedia = {
    searchPhotos: vi.fn().mockResolvedValue({ results: [] }),
    isContentPackSource: vi.fn().mockReturnValue(false),
    importContentPackAsset: vi.fn(),
  };

  return {
    service: new AiDesignerAssetService(
      aiDefaults as any,
      fileService as any,
      storageService as any,
      stockMedia as any
    ),
    aiDefaults,
    fileService,
    storageService,
    adapter,
    stockMedia,
  };
};

const makeContext = (overrides: { orgId?: string; rawInput?: string } = {}) => ({
  raw_input: overrides.rawInput ?? JSON.stringify({
    type: 'asset-request',
    assetNeeds: [
      { slotId: 's1', brief: 'a blue gradient', prefer: 'generate' as const },
    ],
  }),
  metadata: { orgId: overrides.orgId ?? ORG_ID },
} as any);

describe('AiDesignerAssetService', () => {
  it('reads orgId from context metadata', async () => {
    const { service, aiDefaults } = makeService();

    await (service as any)._handler(makeContext());

    expect(aiDefaults.textToImage).toHaveBeenCalledWith(
      ORG_ID,
      expect.any(String),
      expect.any(Object)
    );
  });

  it('reuses a generated localhost file instead of importing it again', async () => {
    const { service, aiDefaults, fileService, stockMedia } = makeService();
    const stored = {
      id: 'stored-file',
      path: 'http://localhost:4200/uploads/org-1/generated.png',
    };
    aiDefaults.textToImage.mockResolvedValue(stored.path);
    fileService.getFileByPath.mockResolvedValue(stored);

    const response = await (service as any)._handler(makeContext());
    const parsed = JSON.parse(response.content);

    expect(parsed.assets.s1).toMatchObject({ fileId: 'stored-file', source: 'generate' });
    expect(fileService.importFromUrl).not.toHaveBeenCalled();
    expect(stockMedia.searchPhotos).not.toHaveBeenCalled();
    expect(aiDefaults.textToImage.mock.calls[0][2].storeArtifact).toBe(false);
  });

  it('does no billable work when the dispatch signal is already aborted', async () => {
    const { service, aiDefaults } = makeService();

    await expect(
      (service as any)._handler(
        {
          ...makeContext(),
          metadata: { orgId: ORG_ID },
        },
        undefined,
        AbortSignal.abort()
      )
    ).rejects.toThrow('Cancelled');
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
  });

  it('threads the dispatch signal into textToImage through a per-attempt signal', async () => {
    const { service, aiDefaults } = makeService();
    const controller = new AbortController();
    let captured: AbortSignal | undefined;
    aiDefaults.textToImage.mockImplementation((_org: string, _prompt: string, opts: any) => {
      captured = opts.signal;
      return new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(new Error('Cancelled')));
      });
    });

    const pending = (service as any)._handler(
      {
        ...makeContext(),
        metadata: { orgId: ORG_ID },
      },
      undefined,
      controller.signal
    );
    await vi.waitFor(() => expect(captured).toBeDefined());
    expect(captured!.aborted).toBe(false);

    controller.abort();

    await expect(pending).rejects.toThrow('Cancelled');
    expect(captured!.aborted).toBe(true);
  });

  it('aborts the per-attempt signal (not the dispatch) when the asset timeout fires', async () => {
    vi.useFakeTimers();
    try {
      const { service, aiDefaults } = makeService();
      let captured: AbortSignal | undefined;
      aiDefaults.textToImage.mockImplementation((_org: string, _prompt: string, opts: any) => {
        captured = opts.signal;
        return new Promise(() => {});
      });
      const dispatch = new AbortController();

      const pending = (service as any)._generateImageWithTimeout(
        ORG_ID,
        { slotId: 's1', brief: 'a blue gradient', prefer: 'generate', aspect: 'square' },
        false,
        dispatch.signal,
        'user-1'
      );
      const rejection = expect(pending).rejects.toThrow('timed out after');
      await vi.advanceTimersByTimeAsync(90_001);
      await rejection;

      // A timed-out attempt is marked abandoned for the media layer's
      // "paid artifact finished" notice; sibling assets keep running.
      expect(captured!.aborted).toBe(true);
      expect(dispatch.signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('threads the requesting user into textToImage so an abandoned result can be announced', async () => {
    const { service, aiDefaults } = makeService();

    await (service as any)._handler({
      ...makeContext(),
      metadata: { orgId: ORG_ID, userId: 'user-1' },
    });

    expect(aiDefaults.textToImage.mock.calls[0][2].userId).toBe('user-1');
  });

  it('returns an error envelope when metadata orgId is missing', async () => {
    const { service, aiDefaults } = makeService();

    const response = await (service as any)._handler(makeContext({ orgId: '' }));

    const parsed = JSON.parse(response.content);
    expect(parsed.type).toBe('error');
    expect(parsed.message).toMatch(/missing orgId/i);
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
  });

  it('clamps assetNeeds to MAX_ASSET_NEEDS = 8', async () => {
    const { service, aiDefaults } = makeService();

    const needs = Array.from({ length: 12 }, (_, i) => ({
      slotId: `slot-${i}`,
      brief: `brief ${i}`,
      prefer: 'generate' as const,
    }));

    const response = await (service as any)._handler(makeContext({
      rawInput: JSON.stringify({ type: 'asset-request', assetNeeds: needs }),
    }));

    const parsed = JSON.parse(response.content);
    expect(Object.keys(parsed.assets).length).toBe(8);
    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(8);
  });

  // KAN-2054: a hosted org at its cap used to pay for a generation whose
  // import then 402'd, then stock and the gradient were refused too. With no
  // headroom, no asset can be kept — so the agent must not start billable work
  // and must tell the conductor why the imagery is missing.
  it('skips billable work and reports storageFull when the workspace has no headroom', async () => {
    const { service, aiDefaults, fileService, storageService, stockMedia } =
      makeService();
    storageService.hasHostedStorageHeadroom.mockResolvedValue(false);

    const response = await (service as any)._handler(makeContext());

    const parsed = JSON.parse(response.content);
    expect(parsed.storageFull).toBe(true);
    expect(parsed.assets).toEqual({});
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
    expect(stockMedia.searchPhotos).not.toHaveBeenCalled();
    expect(fileService.importFromUrl).not.toHaveBeenCalled();
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
  });
});

describe('AiDesignerAssetService asset kinds (icons, vectors, illustrator)', () => {
  const makeKindService = () => {
    const base = makeService();
    const stockMedia = {
      searchPhotos: vi.fn().mockResolvedValue({ results: [] }),
      isContentPackSource: vi.fn().mockReturnValue(false),
      importContentPackAsset: vi.fn(),
      searchIcons: vi.fn().mockResolvedValue({
        results: [
          {
            id: 'mdi:pizza',
            prefix: 'mdi',
            iconName: 'pizza',
            url: 'https://api.iconify.design/mdi/pizza.svg',
          },
        ],
      }),
      searchVectors: vi.fn().mockResolvedValue({
        results: [
          {
            id: 'vec-1',
            url: 'https://pixabay.example/vector.png',
            source: 'pixabay',
          },
        ],
      }),
    };
    const storageService = {
      getLocalAdapterForOrg: vi.fn(),
      hasHostedStorageHeadroom: vi.fn().mockResolvedValue(true),
    };
    return {
      ...base,
      stockMedia,
      storageService,
      service: new AiDesignerAssetService(
        base.aiDefaults as any,
        base.fileService as any,
        storageService as any,
        stockMedia as any
      ),
    };
  };

  const request = (need: Record<string, unknown>) =>
    ({
      raw_input: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [need],
      }),
      metadata: { orgId: ORG_ID },
    }) as any;

  it("resolves a kind:'icon' need via Iconify search, no image pipeline", async () => {
    const { service, stockMedia, aiDefaults } = makeKindService();

    const response = await (service as any)._handler(
      request({ slotId: 'icon', brief: 'pizza slice icon', prefer: 'either', kind: 'icon' })
    );

    const parsed = JSON.parse(response.content);
    const asset = parsed.assets['icon'];
    expect(stockMedia.searchIcons).toHaveBeenCalledWith(ORG_ID, 'pizza slice icon');
    expect(asset.type).toBe('icon');
    expect(asset.iconBody).toContain('<path');
    expect(asset.iconViewBox).toBe('0 0 24 24');
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
  });

  it("still resolves icons when hosted storage has no headroom", async () => {
    const { service, storageService, stockMedia, aiDefaults } = makeKindService();
    storageService.hasHostedStorageHeadroom.mockResolvedValue(false);

    const response = await (service as any)._handler(
      request({ slotId: 'icon', brief: 'pizza slice icon', prefer: 'either', kind: 'icon' })
    );

    const parsed = JSON.parse(response.content);
    // Icons inline as SVG and write no File, so there is nothing storage-full
    // to report when the request carries no storage-writing need.
    expect(parsed.storageFull).toBeUndefined();
    expect(parsed.assets['icon'].iconBody).toContain('<path');
    expect(stockMedia.searchIcons).toHaveBeenCalled();
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
  });

  it('an icon miss resolves to absence — never a placeholder', async () => {
    const { service, stockMedia } = makeKindService();
    stockMedia.searchIcons.mockResolvedValue({ results: [] });

    const response = await (service as any)._handler(
      request({ slotId: 'icon', brief: 'nonexistent', prefer: 'either', kind: 'icon' })
    );

    const parsed = JSON.parse(response.content);
    expect(parsed.assets['icon']).toBeUndefined();
  });

  // Icons inline as SVG instead of writing a File, so a full hosted-storage
  // meter must not drop them along with the storage-writing needs.
  it('still resolves icons when hosted storage is full', async () => {
    const { service, storageService, stockMedia, aiDefaults } = makeKindService();
    storageService.hasHostedStorageHeadroom.mockResolvedValue(false);

    const response = await (service as any)._handler(
      request({ slotId: 'icon', brief: 'pizza slice icon', prefer: 'either', kind: 'icon' })
    );

    const parsed = JSON.parse(response.content);
    // No storage-writing need was in this request, so there is no
    // storage-full degradation to report; the icon still resolves.
    expect(parsed.storageFull).toBeUndefined();
    expect(parsed.assets['icon'].iconBody).toContain('<path');
    expect(stockMedia.searchIcons).toHaveBeenCalled();
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
  });

  it("resolves a kind:'vector' need through stock vector search", async () => {
    const { service, stockMedia, fileService } = makeKindService();

    const response = await (service as any)._handler(
      request({ slotId: 'art', brief: 'pizza doodle', prefer: 'either', kind: 'vector' })
    );

    const parsed = JSON.parse(response.content);
    expect(stockMedia.searchVectors).toHaveBeenCalled();
    expect(fileService.importFromUrl).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({ url: 'https://pixabay.example/vector.png' })
    );
    expect(parsed.assets['art'].type).toBe('image');
  });

  it('a vector miss falls through to the ordinary resolve chain', async () => {
    const { service, stockMedia, aiDefaults } = makeKindService();
    stockMedia.searchVectors.mockResolvedValue({ results: [] });

    await (service as any)._handler(
      request({ slotId: 'art', brief: 'pizza doodle', prefer: 'generate', kind: 'vector' })
    );

    expect(aiDefaults.textToImage).toHaveBeenCalled();
  });

  it("an illustration need prompts for graphic style and skips the photographic layout language", async () => {
    const { service, aiDefaults } = makeKindService();

    await (service as any)._handler(
      request({
        slotId: 'hero',
        brief: 'retro pizza slice illustration',
        prefer: 'generate',
        kind: 'illustration',
        heroLayout: 'hero-fullbleed',
      })
    );

    const prompt = aiDefaults.textToImage.mock.calls[0][1] as string;
    expect(prompt).toContain('ILLUSTRATION');
    expect(prompt).not.toContain('photographic composition');
    // The no-baked-in-text negative still applies to every generation.
    expect(prompt).toContain('No text');
  });

  it('a photo need is byte-identical to the old prompt path', async () => {
    const { service, aiDefaults } = makeKindService();

    await (service as any)._handler(
      request({
        slotId: 'image',
        brief: 'overhead pizza',
        prefer: 'generate',
        heroLayout: 'hero-fullbleed',
      })
    );

    const prompt = aiDefaults.textToImage.mock.calls[0][1] as string;
    expect(prompt).toContain('Full-bleed photographic composition');
    expect(prompt).not.toContain('ILLUSTRATION');
  });
});

describe('AiDesignerAssetService content-pack minting', () => {
  const makeContentPackService = () => {
    const base = makeService();
    const stockMedia = {
      searchPhotos: vi.fn().mockResolvedValue({
        results: [
          {
            id: 'vect-photo-1',
            url: 'https://preview.vecteezy.example/photo.jpg',
            source: 'vecteezy',
            attribution: { author: 'Ada' },
          },
        ],
      }),
      searchVectors: vi.fn().mockResolvedValue({
        results: [
          {
            id: 'vect-vector-1',
            url: 'https://preview.vecteezy.example/vector.svg',
            source: 'vecteezy',
            attribution: { author: 'Grace' },
          },
        ],
      }),
      isContentPackSource: vi.fn((source?: string) => source === 'vecteezy'),
      importContentPackAsset: vi.fn(async (_orgId: string, source: string, id: string, type: string) => ({
        url: `https://licensed.vecteezy.example/${id}.${type === 'vectors' ? 'svg' : 'jpg'}`,
        capability: type,
      })),
    };
    return {
      service: new AiDesignerAssetService(
        base.aiDefaults as any,
        base.fileService as any,
        {
          getLocalAdapterForOrg: vi.fn(),
          hasHostedStorageHeadroom: vi.fn().mockResolvedValue(true),
        } as any,
        stockMedia as any
      ),
      fileService: base.fileService,
      stockMedia,
    };
  };

  const request = (need: Record<string, unknown>) =>
    ({
      raw_input: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [need],
      }),
      metadata: { orgId: ORG_ID },
    }) as any;

  it('mints a licensed content-pack photo before importing it', async () => {
    const { service, fileService, stockMedia } = makeContentPackService();

    const response = await (service as any)._handler(
      request({ slotId: 'photo', brief: 'team meeting', prefer: 'stock' })
    );

    expect(stockMedia.importContentPackAsset).toHaveBeenCalledWith(
      ORG_ID,
      'vecteezy',
      'vect-photo-1',
      'photos'
    );
    expect(fileService.importFromUrl).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({
        url: 'https://licensed.vecteezy.example/vect-photo-1.jpg',
        source: 'vecteezy',
        attribution: { author: 'Ada' },
        rasterizeSvg: true,
      })
    );
    expect(fileService.importFromUrl).not.toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({
        url: 'https://preview.vecteezy.example/photo.jpg',
      })
    );
    const parsed = JSON.parse(response.content);
    expect(parsed.assets['photo'].source).toBe('stock');
  });

  it('keeps the attribution disclosed by the content-pack download', async () => {
    const { service, fileService, stockMedia } = makeContentPackService();
    stockMedia.importContentPackAsset.mockResolvedValue({
      url: 'https://licensed.vecteezy.example/vect-photo-1.jpg',
      capability: 'photos',
      attribution: {
        requiresAttribution: true,
        attributionUrl: 'https://vecteezy.example/credit',
      },
    });

    await (service as any)._handler(
      request({ slotId: 'photo', brief: 'team meeting', prefer: 'stock' })
    );

    expect(fileService.importFromUrl).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({
        url: 'https://licensed.vecteezy.example/vect-photo-1.jpg',
        attribution: {
          author: 'Ada',
          requiresAttribution: true,
          attributionUrl: 'https://vecteezy.example/credit',
        },
      })
    );
  });

  it('mints a licensed content-pack vector with the vectors capability', async () => {
    const { service, fileService, stockMedia } = makeContentPackService();

    await (service as any)._handler(
      request({ slotId: 'art', brief: 'pizza doodle', prefer: 'either', kind: 'vector' })
    );

    expect(stockMedia.importContentPackAsset).toHaveBeenCalledWith(
      ORG_ID,
      'vecteezy',
      'vect-vector-1',
      'vectors'
    );
    expect(fileService.importFromUrl).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({
        url: 'https://licensed.vecteezy.example/vect-vector-1.svg',
        rasterizeSvg: true,
      })
    );
  });

  it('fails rather than importing the preview when a content-pack item has no id', async () => {
    const { service, fileService, stockMedia } = makeContentPackService();
    stockMedia.searchPhotos.mockResolvedValue({
      results: [
        {
          id: '',
          url: 'https://preview.vecteezy.example/no-id.jpg',
          source: 'vecteezy',
        },
      ],
    });

    await (service as any)._handler(
      request({ slotId: 'photo', brief: 'team meeting', prefer: 'stock' })
    );

    expect(stockMedia.importContentPackAsset).not.toHaveBeenCalled();
    expect(fileService.importFromUrl).not.toHaveBeenCalled();
  });
});

describe('AiDesignerAssetService per-aspect generation (Phase 3)', () => {
  it('generates one asset per aspect need, keyed slotId:aspect', async () => {
    const { service, aiDefaults } = makeService();

    const response = await (service as any)._handler(makeContext({
      rawInput: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [
          { slotId: 's1', brief: 'a blue gradient', prefer: 'generate', aspect: 'square' },
          { slotId: 's1', brief: 'a blue gradient', prefer: 'generate', aspect: 'wide' },
        ],
      }),
    }));

    const parsed = JSON.parse(response.content);
    expect(Object.keys(parsed.assets).sort()).toEqual(['s1:square', 's1:wide']);
    expect(parsed.assets['s1:square'].aspect).toBe('square');
    expect(parsed.assets['s1:wide'].aspect).toBe('wide');
    expect(aiDefaults.textToImage).toHaveBeenCalledWith(
      ORG_ID,
      expect.any(String),
      expect.objectContaining({ aspect: 'square' })
    );
    expect(aiDefaults.textToImage).toHaveBeenCalledWith(
      ORG_ID,
      expect.any(String),
      expect.objectContaining({ aspect: 'wide' })
    );
  });

  it('passes the aspect orientation to the stock search on generate failure', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    stockMedia.searchPhotos.mockResolvedValue({
      results: [
        {
          id: 'p1',
          url: 'https://example.com/stock.png',
          source: 'unsplash',
          attribution: undefined,
        },
      ],
    });

    const response = await (service as any)._handler(makeContext({
      rawInput: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [
          { slotId: 's1', brief: 'mountain lake', prefer: 'either', aspect: 'wide' },
        ],
      }),
    }));

    expect(stockMedia.searchPhotos).toHaveBeenCalledWith(
      ORG_ID,
      'mountain lake',
      1,
      'landscape'
    );
    const parsed = JSON.parse(response.content);
    expect(parsed.assets['s1:wide'].source).toBe('stock');
  });

  it('appends a layout suffix for hero slots and leaves non-hero briefs untouched', async () => {
    const { service, aiDefaults } = makeService();

    await (service as any)._handler(makeContext({
      rawInput: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [
          {
            slotId: 'hero',
            brief: 'coffee beans on wood',
            prefer: 'generate',
            aspect: 'wide',
            heroLayout: 'side-by-side',
          },
          {
            slotId: 'icon',
            brief: 'small coffee cup icon',
            prefer: 'generate',
            aspect: 'square',
          },
        ],
      }),
    }));

    const heroPrompt = aiDefaults.textToImage.mock.calls.find(
      (call) => call[2]?.aspect === 'wide'
    );
    expect(heroPrompt[1]).toContain('coffee beans on wood');
    expect(heroPrompt[1]).toContain('Wide 16:9 composition.');
    expect(heroPrompt[1]).toContain('Full-bleed photographic composition to every edge');
    expect(heroPrompt[1]).toContain('right half');

    const plainPrompt = aiDefaults.textToImage.mock.calls.find(
      (call) => call[2]?.aspect === 'square'
    );
    expect(plainPrompt[1]).toContain('small coffee cup icon');
    expect(plainPrompt[1]).not.toContain('composition');
  });

  it('appends the no-baked-in-text instruction to every generated prompt', async () => {
    const { service, aiDefaults } = makeService();

    await (service as any)._handler(makeContext({
      rawInput: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [
          { slotId: 's1', brief: 'a blue gradient', prefer: 'generate' },
          {
            slotId: 'hero',
            brief: 'coffee beans on wood',
            prefer: 'generate',
            aspect: 'wide',
            heroLayout: 'side-by-side',
          },
        ],
      }),
    }));

    for (const call of aiDefaults.textToImage.mock.calls) {
      expect(call[1]).toContain(
        'No text, no words, no letters, no typography, no watermark, no logo.'
      );
      // Image models reach for real branded products (live: sneakers with
      // clear Nike swooshes) — a trademark problem, not just a visual one.
      expect(call[1]).toContain(
        'No recognizable brand logos, trademarks, or real-world branded products — generic unbranded designs only.'
      );
    }
  });

  it('strips brand-asking words from a stock search but never adds the generation suffix', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    stockMedia.searchPhotos.mockResolvedValue({ results: [] });

    await (service as any)._handler(makeContext({
      rawInput: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [
          {
            slotId: 's1',
            brief: 'branded mountain lake logo, trademark watermark',
            prefer: 'either',
            aspect: 'wide',
          },
        ],
      }),
    }));

    // A search API has no negative-prompt lever, so the only defence is not
    // asking for a mark — but the generation-only suffix still never leaks in.
    const query = stockMedia.searchPhotos.mock.calls[0][1] as string;
    expect(query).toBe('mountain lake');
    expect(query).not.toMatch(/brand|logo|trademark|watermark/i);
    expect(query).not.toContain('No text, no words');
    expect(stockMedia.searchPhotos).toHaveBeenCalledWith(
      ORG_ID,
      'mountain lake',
      1,
      'landscape'
    );
  });

  it('passes the brief\'s mood and setting words through to the stock query', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    stockMedia.searchPhotos.mockResolvedValue({ results: [] });

    await (service as any)._handler(makeContext({
      rawInput: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [
          {
            slotId: 's1',
            brief: 'full-bleed moody stock photo of a cheese-pull slice over dark wood',
            prefer: 'stock',
            aspect: 'wide',
          },
        ],
      }),
    }));

    // The only words a stock query may lose are brand-asking ones — a search
    // engine is the ONLY place the plan's mood reaches the pixels, so
    // "moody"/"dark wood" must survive verbatim (live: they did, and the
    // missing piece was the treatment steering, not the query).
    const query = stockMedia.searchPhotos.mock.calls[0][1] as string;
    expect(query).toContain('moody');
    expect(query).toContain('dark wood');
  });

  it('keeps an all-brand-token brief intact rather than searching for nothing', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    stockMedia.searchPhotos.mockResolvedValue({ results: [] });

    await (service as any)._handler(makeContext({
      rawInput: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [
          { slotId: 's1', brief: 'logo branding', prefer: 'either', aspect: 'wide' },
        ],
      }),
    }));

    expect(stockMedia.searchPhotos.mock.calls[0][1]).toBe('logo branding');
  });

  it('captures the provider item id on a stock asset', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    stockMedia.searchPhotos.mockResolvedValue({
      results: [
        {
          id: 'unsplash-abc',
          url: 'https://example.com/stock.png',
          source: 'unsplash',
        },
      ],
    });

    const response = await (service as any)._handler(makeContext({
      rawInput: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [
          { slotId: 's1', brief: 'mountain lake', prefer: 'stock', aspect: 'wide' },
        ],
      }),
    }));

    const parsed = JSON.parse(response.content);
    expect(parsed.assets['s1:wide']).toMatchObject({
      source: 'stock',
      stockId: 'unsplash-abc',
    });
  });

  it('records heroLayout only on GENERATED assets (stock never obeyed the prompt)', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    stockMedia.searchPhotos.mockResolvedValue({
      results: [{ id: 'p1', url: 'https://example.com/stock.png', source: 'unsplash' }],
    });

    const generated = await service.regenerateForSlot(ORG_ID, {
      slotId: 'gen',
      brief: 'coffee bag',
      prefer: 'generate',
      aspect: 'wide',
      heroLayout: 'split-panel',
    });
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    const stocked = await (service as any)._resolveAsset(ORG_ID, {
      slotId: 'stk',
      brief: 'coffee bag',
      prefer: 'either',
      aspect: 'wide',
      heroLayout: 'split-panel',
    });

    expect(generated!.heroLayout).toBe('split-panel');
    expect(stocked!.source).toBe('stock');
    expect(stocked!.heroLayout).toBeUndefined();
  });
});

describe('AiDesignerAssetService regeneration (regenerateAsset fix)', () => {
  it('regenerateForSlot delegates to the resolve path with the strengthened negative prompt', async () => {
    const { service, aiDefaults } = makeService();

    const result = await service.regenerateForSlot(ORG_ID, {
      slotId: 'v1:hero',
      brief: 'coffee beans on wood',
      prefer: 'generate',
      aspect: 'square',
    });

    expect(result).toMatchObject({
      slotId: 'v1:hero',
      fileId: 'file-1',
      source: 'generate',
    });
    const prompt = aiDefaults.textToImage.mock.calls[0][1] as string;
    expect(prompt).toContain('coffee beans on wood');
    expect(prompt).toContain(
      'No text, no words, no letters, no typography, no watermark, no logo.'
    );
    expect(prompt).toContain(
      'Plain unbranded packaging or surfaces — absolutely no printed text, labels, or logos on any object.'
    );
    // The regeneration negative is harder still: the first attempt already
    // carried the standard suffix and the model branded the product anyway.
    expect(prompt).toContain(
      'No brand marks, emblems, monograms, logo-shaped details or real celebrity likenesses of any kind'
    );
  });

  it('promotes a prefer:"stock" need to "either" so the regeneration can reach the generator', async () => {
    const { service, aiDefaults, stockMedia } = makeService();

    const result = await service.regenerateForSlot(ORG_ID, {
      slotId: 'v1:hero',
      brief: 'coffee beans on wood',
      prefer: 'stock',
      aspect: 'square',
    });

    // Unpromoted, a stock-only need skipped the generate block entirely and
    // just re-ran the same deterministic (and cached) search.
    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(1);
    expect(aiDefaults.textToImage.mock.calls[0][1]).toContain(
      'Plain unbranded packaging'
    );
    expect(stockMedia.searchPhotos).not.toHaveBeenCalled();
    expect(result!.source).toBe('generate');
  });

  it('honors stockOnly on a regeneration instead of promoting it', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    stockMedia.searchPhotos.mockResolvedValue({
      results: [
        { id: 'p1', url: 'https://example.com/one.png', source: 'unsplash' },
        { id: 'p2', url: 'https://example.com/two.png', source: 'unsplash' },
      ],
    });

    const result = await service.regenerateForSlot(ORG_ID, {
      slotId: 'v1:hero',
      brief: 'generic unbranded. sneaker on concrete',
      prefer: 'stock',
      stockOnly: true,
      aspect: 'square',
    });

    // The conductor switched technique on purpose (brand_safety): the image
    // model already failed on that defect, so promoting back to a generate is
    // exactly the re-roll the switch exists to avoid.
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
    expect(stockMedia.searchPhotos).toHaveBeenCalledTimes(1);
    expect(result!.source).toBe('stock');
  });

  it('leaves a prefer:"stock" need alone on a NORMAL (non-regenerate) resolve', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    stockMedia.searchPhotos.mockResolvedValue({
      results: [{ id: 'p1', url: 'https://example.com/stock.png', source: 'unsplash' }],
    });

    const result = await (service as any)._resolveAsset(ORG_ID, {
      slotId: 'v1:hero',
      brief: 'coffee beans on wood',
      prefer: 'stock',
      aspect: 'square',
    });

    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
    expect(result.source).toBe('stock');
  });

  it('excludes the previous pick from a regenerated stock search', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    stockMedia.searchPhotos.mockResolvedValue({
      results: [
        { id: 'p1', url: 'https://example.com/one.png', source: 'unsplash' },
        { id: 'p2', url: 'https://example.com/two.png', source: 'unsplash' },
      ],
    });

    const result = await service.regenerateForSlot(ORG_ID, {
      slotId: 'v1:hero',
      brief: 'coffee beans on wood',
      prefer: 'either',
      aspect: 'square',
      excludeStockId: 'p1',
    });

    expect(result).toMatchObject({ source: 'stock', stockId: 'p2' });
  });

  it('drops the first hit when a regeneration recorded no previous pick', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    stockMedia.searchPhotos.mockResolvedValue({
      results: [
        { id: 'p1', url: 'https://example.com/one.png', source: 'unsplash' },
        { id: 'p2', url: 'https://example.com/two.png', source: 'unsplash' },
      ],
    });

    const result = await service.regenerateForSlot(ORG_ID, {
      slotId: 'v1:hero',
      brief: 'coffee beans on wood',
      prefer: 'either',
      aspect: 'square',
    });

    // The first hit IS the repeat — the search is deterministic and cached.
    expect(result).toMatchObject({ source: 'stock', stockId: 'p2' });
  });

  it('degrades honestly when the exclusion leaves no stock candidates', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    stockMedia.searchPhotos.mockResolvedValue({
      results: [{ id: 'p1', url: 'https://example.com/one.png', source: 'unsplash' }],
    });

    const result = await service.regenerateForSlot(ORG_ID, {
      slotId: 'v1:hero',
      brief: 'coffee beans on wood',
      prefer: 'either',
      aspect: 'square',
      excludeStockId: 'p1',
    });

    // Gradient last resort, never the rejected photo handed straight back.
    expect(result!.source).toBe('gradient');
  });

  it('keeps the FIRST hit on a normal (non-regenerate) search', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    stockMedia.searchPhotos.mockResolvedValue({
      results: [
        { id: 'p1', url: 'https://example.com/one.png', source: 'unsplash' },
        { id: 'p2', url: 'https://example.com/two.png', source: 'unsplash' },
      ],
    });

    const result = await (service as any)._resolveAsset(ORG_ID, {
      slotId: 'v1:hero',
      brief: 'coffee beans on wood',
      prefer: 'either',
      aspect: 'square',
    });

    expect(result.stockId).toBe('p1');
  });

  it('routes a regenerate-flagged request through the harder prompt; normal requests stay untouched', async () => {
    const { service, aiDefaults } = makeService();

    await (service as any)._handler(makeContext({
      rawInput: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [
          { slotId: 'v1:hero', brief: 'coffee beans', prefer: 'generate', aspect: 'square' },
        ],
        regenerate: true,
      }),
    }));
    await (service as any)._handler(makeContext());

    expect(aiDefaults.textToImage.mock.calls[0][1]).toContain(
      'Plain unbranded packaging'
    );
    expect(aiDefaults.textToImage.mock.calls[1][1]).not.toContain(
      'Plain unbranded packaging'
    );
  });
});

describe('AiDesignerAssetService degradation hardening (workstream 5)', () => {
  it('retries image generation once before falling back to stock', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    stockMedia.searchPhotos.mockResolvedValue({
      results: [
        {
          id: 'p1',
          url: 'https://example.com/stock.png',
          source: 'unsplash',
          attribution: undefined,
        },
      ],
    });

    const response = await (service as any)._handler(makeContext());

    // 1 initial attempt + 1 retry, then stock.
    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(2);
    expect(stockMedia.searchPhotos).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(response.content);
    expect(parsed.assets.s1.source).toBe('stock');
  });

  it('does not retry when the first generation succeeds', async () => {
    const { service, aiDefaults, stockMedia } = makeService();

    const response = await (service as any)._handler(makeContext());

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(1);
    expect(stockMedia.searchPhotos).not.toHaveBeenCalled();
    const parsed = JSON.parse(response.content);
    expect(parsed.assets.s1.source).toBe('generate');
  });

  it('returns null and logs an error when even the gradient fallback fails', async () => {
    const { service, aiDefaults, stockMedia } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    stockMedia.searchPhotos.mockResolvedValue({ results: [] });
    (service as any)._storageService = {
      getLocalAdapterForOrg: vi
        .fn()
        .mockRejectedValue(new Error('storage exploded')),
      hasHostedStorageHeadroom: vi.fn().mockResolvedValue(true),
    };
    const errorSpy = vi
      .spyOn((service as any)._logger, 'error')
      .mockImplementation(() => undefined);

    const response = await (service as any)._handler(makeContext());

    const parsed = JSON.parse(response.content);
    expect(parsed.assets).toEqual({});
    expect(errorSpy).toHaveBeenCalledWith(
      'Gradient fallback failed for slot s1 (kind=unknown name=Error message=storage exploded)',
      'AiDesignerAssetService'
    );
    expect(errorSpy.mock.calls[0][0]).toContain('storage exploded');
  });
});


describe('AiDesignerAssetService intrinsic size analysis (round 7 workstream D)', () => {
  const KEY = '2026/07/30/hero.png';
  let tmpDir: string;

  // Flat mid-grey field with one high-contrast blob in the RIGHT third —
  // exactly the "coffee bag on the right half" shape the split/sidebar
  // generation prompt asks for.
  const rightSubjectScene = async () => {
    const blob = await sharp({
      create: { width: 300, height: 300, channels: 3, background: '#ff0000' },
    })
      .png()
      .toBuffer();
    return sharp({
      create: { width: 1600, height: 900, channels: 3, background: '#808080' },
    }).composite([{ input: blob, left: 1050, top: 300 }]);
  };

  const rightSubjectPng = async () => (await rightSubjectScene()).png().toBuffer();

  // The SAME scene in the container every generated asset actually uses.
  const rightSubjectWebp = async () =>
    (await rightSubjectScene()).webp({ lossless: true }).toBuffer();

  const makeLocalService = (uploadPath = KEY) => {
    const aiDefaults = {
      textToImage: vi.fn().mockResolvedValue('https://example.com/img.png'),
    };
    const file = {
      id: 'file-1',
      path: `http://localhost:4200/uploads/${uploadPath}`,
    };
    const fileService = {
      getFileByPath: vi.fn().mockResolvedValue(null),
      importFromUrl: vi.fn().mockResolvedValue(file),
      saveGeneratedMedia: vi.fn().mockResolvedValue(file),
    };
    const storageService = {
      getLocalAdapterForOrg: vi.fn().mockResolvedValue({
        writeBuffer: vi.fn().mockResolvedValue('/fallback.png'),
      }),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      hasHostedStorageHeadroom: vi.fn().mockResolvedValue(true),
    };
    const stockMedia = { searchPhotos: vi.fn().mockResolvedValue({ results: [] }), isContentPackSource: vi.fn().mockReturnValue(false) };
    return {
      service: new AiDesignerAssetService(
        aiDefaults as any,
        fileService as any,
        storageService as any,
        stockMedia as any
      ),
      aiDefaults,
    };
  };

  beforeEach(() => {
    tmpDir = path.join(os.tmpdir(), `asset-analysis-test-${Date.now()}`);
    mkdirSync(path.join(tmpDir, '2026', '07', '30'), { recursive: true });
    vi.stubEnv('FRONTEND_URL', 'http://localhost:4200');
    vi.stubEnv('UPLOAD_DIRECTORY', tmpDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  });

  // Round 7 workstream D: the sharp-`attention` probe that used to fill
  // `subjectPoint` here is gone — it was a saliency heuristic that measured
  // drop shadows (live: 0.0625 and 0.281 against true centroids of 0.398 and
  // 0.520). Asset resolution now reads the intrinsic SIZE only; the crop
  // defaults to centre and the composer escalates to the real VLM detector
  // for risky crops.
  it('reports the intrinsic dimensions of a generated asset and NO subjectPoint', async () => {
    writeFileSync(path.join(tmpDir, KEY), await rightSubjectPng());
    const { service } = makeLocalService();

    const result = await (service as any)._resolveAsset(ORG_ID, {
      slotId: 'hero',
      brief: 'a coffee bag',
      prefer: 'generate',
      aspect: 'wide',
      heroLayout: 'split-panel',
    });

    expect(result.naturalWidth).toBe(1600);
    expect(result.naturalHeight).toBe(900);
    expect(result.subjectPoint).toBeUndefined();
  });

  it('reads a WebP asset the same way (every generated asset lands as .webp)', async () => {
    const webpKey = '2026/07/30/hero.webp';
    writeFileSync(path.join(tmpDir, webpKey), await rightSubjectWebp());
    const { service } = makeLocalService(webpKey);

    const result = await (service as any)._resolveAsset(ORG_ID, {
      slotId: 'hero',
      brief: 'a coffee bag',
      prefer: 'generate',
      aspect: 'wide',
      heroLayout: 'split-panel',
    });

    expect(result.naturalWidth).toBe(1600);
    expect(result.naturalHeight).toBe(900);
    expect(result.subjectPoint).toBeUndefined();
  });

  it('is fail-soft: an unreadable file leaves the analysis fields undefined and still resolves the asset', async () => {
    // Nothing written to disk — readFile rejects.
    const { service } = makeLocalService();
    const warnSpy = vi
      .spyOn((service as any)._logger, 'warn')
      .mockImplementation(() => undefined);

    const result = await (service as any)._resolveAsset(ORG_ID, {
      slotId: 'hero',
      brief: 'a coffee bag',
      prefer: 'generate',
      aspect: 'wide',
    });

    expect(result).toMatchObject({ fileId: 'file-1', source: 'generate' });
    expect(result.subjectPoint).toBeUndefined();
    expect(result.naturalWidth).toBeUndefined();
    expect(result.naturalHeight).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Asset size analysis skipped')
    );
  });

  it('never throws when sharp itself blows up on a corrupt file', async () => {
    writeFileSync(path.join(tmpDir, KEY), Buffer.from('not an image at all'));
    const { service } = makeLocalService();
    vi.spyOn((service as any)._logger, 'warn').mockImplementation(() => undefined);

    const result = await (service as any)._resolveAsset(ORG_ID, {
      slotId: 'hero',
      brief: 'a coffee bag',
      prefer: 'generate',
      aspect: 'wide',
    });

    expect(result.fileId).toBe('file-1');
    expect(result.subjectPoint).toBeUndefined();
  });

  it('refuses to read outside UPLOAD_DIRECTORY (traversal guard)', async () => {
    const { service } = makeLocalService('../../../etc/passwd');
    const warnSpy = vi
      .spyOn((service as any)._logger, 'warn')
      .mockImplementation(() => undefined);

    const result = await (service as any)._resolveAsset(ORG_ID, {
      slotId: 'hero',
      brief: 'a coffee bag',
      prefer: 'generate',
      aspect: 'wide',
    });

    expect(result.subjectPoint).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      'Asset size analysis skipped for http://localhost:4200/uploads/../../../etc/passwd (kind=unknown name=Error message=upload path escapes storage root: http://localhost:4200/uploads/../../../etc/passwd)'
    );
  });

  it('skips the analysis entirely for a non-local (remote) asset path', async () => {
    const { service } = makeLocalService();
    (service as any)._fileService.importFromUrl.mockResolvedValue({
      id: 'file-1',
      path: 'https://cdn.example.com/hero.png',
    });

    const result = await (service as any)._resolveAsset(ORG_ID, {
      slotId: 'hero',
      brief: 'a coffee bag',
      prefer: 'generate',
      aspect: 'wide',
    });

    expect(result.fileId).toBe('file-1');
    expect(result.naturalWidth).toBeUndefined();
  });
});

// Round 7 C4: the gradient last resort always wrote 512x512, so a portrait or
// ultra-wide run got a SQUARE placeholder — and its wrong intrinsic size then
// fed the composer's focal-point maths.
describe('AiDesignerAssetService gradient fallback aspect (round 7 C4)', () => {
  const gradientFor = async (aspect?: 'square' | 'wide' | 'tall') => {
    const written: Buffer[] = [];
    const aiDefaults = {
      textToImage: vi.fn().mockRejectedValue(new Error('provider down')),
    };
    const fileService = {
      importFromUrl: vi.fn(),
      saveGeneratedMedia: vi
        .fn()
        .mockResolvedValue({ id: 'file-1', path: '/fallback.png' }),
    };
    const storageService = {
      getLocalAdapterForOrg: vi.fn().mockResolvedValue({
        writeBuffer: vi.fn(async (buffer: Buffer) => {
          written.push(buffer);
          return '/fallback.png';
        }),
      }),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      hasHostedStorageHeadroom: vi.fn().mockResolvedValue(true),
    };
    const stockMedia = { searchPhotos: vi.fn().mockResolvedValue({ results: [] }), isContentPackSource: vi.fn().mockReturnValue(false) };
    const service = new AiDesignerAssetService(
      aiDefaults as any,
      fileService as any,
      storageService as any,
      stockMedia as any
    );

    const result = await (service as any)._resolveAsset(ORG_ID, {
      slotId: 'hero',
      brief: 'a blue gradient',
      prefer: 'either',
      ...(aspect ? { aspect } : {}),
    });
    expect(result.source).toBe('gradient');
    return sharp(written[0]).metadata();
  };

  it('writes a square placeholder for a square need', async () => {
    const meta = await gradientFor('square');
    expect(meta.width).toBe(512);
    expect(meta.height).toBe(512);
  });

  it('writes a 16:9 placeholder for a wide need', async () => {
    const meta = await gradientFor('wide');
    expect(meta.width! / meta.height!).toBeCloseTo(16 / 9, 5);
    expect(meta.width).toBeGreaterThan(meta.height!);
  });

  it('writes a 9:16 placeholder for a tall need', async () => {
    const meta = await gradientFor('tall');
    expect(meta.height! / meta.width!).toBeCloseTo(16 / 9, 5);
    expect(meta.height).toBeGreaterThan(meta.width!);
  });

  it('falls back to square when the need names no aspect', async () => {
    const meta = await gradientFor();
    expect(meta.width).toBe(512);
    expect(meta.height).toBe(512);
  });
});

// Round 7 C3: a PAYLOAD-level `referenceFileIds` array is still not an input
// to this agent — conditioning rides per-need as `sourceFileId`/`sourceUrl`
// (stamped by the conductor on background/hero slots), which the agent
// resolves and sends to the image-to-image default (see the i2i block below).
describe('AiDesignerAssetService reference images are not an asset input (round 7 C3)', () => {
  it('ignores referenceFileIds entirely and never forwards them to generation', async () => {
    const { service, aiDefaults } = makeService();

    await (service as any)._handler(
      makeContext({
        rawInput: JSON.stringify({
          type: 'asset-request',
          assetNeeds: [{ slotId: 's1', brief: 'a blue gradient', prefer: 'generate' }],
          referenceFileIds: ['file-ref-1', 'file-ref-2'],
        }),
      })
    );

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(1);
    const [, prompt, opts] = aiDefaults.textToImage.mock.calls[0];
    expect(prompt).not.toContain('file-ref-1');
    expect(JSON.stringify(opts)).not.toContain('file-ref');
  });
});

// PR D: reference-image conditioning. A need carrying a source image tries
// the org's image-to-image default FIRST; the fallback chain is
// i2i → text-to-image → stock.
describe('AiDesignerAssetService image-to-image conditioning (PR D)', () => {
  const makeI2iService = () => {
    const base = makeService();
    const aiDefaults = {
      ...base.aiDefaults,
      imageToImage: vi.fn().mockResolvedValue('https://example.com/i2i.png'),
    };
    const service = new AiDesignerAssetService(
      aiDefaults as any,
      base.fileService as any,
      base.storageService as any,
      base.stockMedia as any
    );
    return { ...base, aiDefaults, service };
  };

  const sourceRequest = (need: Record<string, unknown>) =>
    makeContext({
      rawInput: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [
          { slotId: 's1', brief: 'a pool poster background', prefer: 'generate', ...need },
        ],
      }),
    });

  it('prefers image-to-image when the need carries a sourceUrl', async () => {
    const { service, aiDefaults, fileService } = makeI2iService();

    const response = await (service as any)._handler(
      sourceRequest({ sourceUrl: 'https://cdn.example/ref.png' })
    );

    expect(aiDefaults.imageToImage).toHaveBeenCalledWith(
      ORG_ID,
      expect.any(String),
      'https://cdn.example/ref.png',
      expect.objectContaining({ signal: expect.any(AbortSignal), userId: undefined })
    );
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
    expect(fileService.importFromUrl).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({ url: 'https://example.com/i2i.png' })
    );
    expect(JSON.parse(response.content).assets['s1'].source).toBe('generate');
  });

  it('resolves a sourceFileId to an inline image via the File row', async () => {
    const { service, aiDefaults, fileService } = makeI2iService();
    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#336699' },
    })
      .png()
      .toBuffer();
    fileService.getFileById = vi.fn().mockResolvedValue({
      id: 'ref-1',
      path: `data:image/png;base64,${png.toString('base64')}`,
    });

    await (service as any)._handler(sourceRequest({ sourceFileId: 'ref-1' }));

    expect(fileService.getFileById).toHaveBeenCalledWith(ORG_ID, 'ref-1');
    expect(aiDefaults.imageToImage).toHaveBeenCalledWith(
      ORG_ID,
      expect.any(String),
      expect.stringMatching(/^data:image\/jpeg;base64,/),
      expect.objectContaining({ signal: expect.any(AbortSignal), userId: undefined })
    );
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
  });

  it('falls back to text-to-image when the i2i default is unconfigured', async () => {
    const { service, aiDefaults } = makeI2iService();
    aiDefaults.imageToImage.mockRejectedValue(
      new DefaultNotConfiguredError('image-to-image')
    );

    const response = await (service as any)._handler(
      sourceRequest({ sourceUrl: 'https://cdn.example/ref.png' })
    );

    expect(aiDefaults.imageToImage).toHaveBeenCalledTimes(1);
    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(response.content).assets['s1'].source).toBe('generate');
  });

  it('allows steered text-to-image for a strict subject when i2i is not configured', async () => {
    const { service, aiDefaults } = makeI2iService();
    aiDefaults.imageToImage.mockRejectedValue(
      new DefaultNotConfiguredError('image-to-image')
    );

    const response = await (service as any)._handler(
      sourceRequest({
        sourceUrl: 'https://cdn.example/ref.png',
        allowStockFallback: false,
      })
    );

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(response.content).assets['s1'].source).toBe('generate');
  });

  it('falls back to text-to-image when the i2i call fails', async () => {
    const { service, aiDefaults } = makeI2iService();
    aiDefaults.imageToImage.mockRejectedValue(new Error('provider down'));

    const response = await (service as any)._handler(
      sourceRequest({ sourceUrl: 'https://cdn.example/ref.png' })
    );

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(response.content).assets['s1'].source).toBe('generate');
  });

  it('full fallback order: i2i failure → t2i failure → stock', async () => {
    const { service, aiDefaults, stockMedia, fileService } = makeI2iService();
    aiDefaults.imageToImage.mockRejectedValue(new Error('i2i down'));
    aiDefaults.textToImage.mockRejectedValue(new Error('t2i down'));
    stockMedia.searchPhotos.mockResolvedValue({
      results: [{ id: 'p1', url: 'https://example.com/stock.png', source: 'unsplash' }],
    });

    const response = await (service as any)._handler(
      sourceRequest({ sourceUrl: 'https://cdn.example/ref.png' })
    );

    expect(stockMedia.searchPhotos).toHaveBeenCalled();
    expect(fileService.importFromUrl).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({ url: 'https://example.com/stock.png' })
    );
    expect(JSON.parse(response.content).assets['s1'].source).toBe('stock');
  });

  it('returns no asset instead of substituting stock when the subject requires a reference', async () => {
    const { service, aiDefaults, stockMedia, fileService } = makeI2iService();
    aiDefaults.imageToImage.mockRejectedValue(new Error('i2i down'));
    aiDefaults.textToImage.mockRejectedValue(new Error('t2i down'));

    const response = await (service as any)._handler(
      sourceRequest({
        sourceUrl: 'https://cdn.example/ref.png',
        allowStockFallback: false,
      })
    );

    expect(stockMedia.searchPhotos).not.toHaveBeenCalled();
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
    expect(fileService.importFromUrl).not.toHaveBeenCalled();
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
    expect(JSON.parse(response.content).assets).toEqual({});
  });

  it('returns no asset for a sourceUrl that is neither https nor an image data URI', async () => {
    const { service, aiDefaults } = makeI2iService();

    const response = await (service as any)._handler(sourceRequest({ sourceUrl: 'file:///etc/passwd' }));

    expect(aiDefaults.imageToImage).not.toHaveBeenCalled();
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
    expect(JSON.parse(response.content).assets).toEqual({});
  });

  it('returns no asset instead of generating unconditioned imagery when sourceFileId resolution fails', async () => {
    const { service, aiDefaults, fileService } = makeI2iService();
    fileService.getFileById = vi.fn().mockResolvedValue(null);

    const response = await (service as any)._handler(sourceRequest({ sourceFileId: 'gone' }));

    expect(aiDefaults.imageToImage).not.toHaveBeenCalled();
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
    expect(JSON.parse(response.content).assets).toEqual({});
  });
});

// PR D: the second generation attempt is conditional — only transient
// failures (timeouts, rate limits, 5xx, network) earn the retry; definitive
// ones (unconfigured default, auth/quota, budget) fall to stock immediately.
describe('AiDesignerAssetService conditional generation retry (PR D)', () => {
  const makeRetryService = () => {
    const base = makeService();
    base.stockMedia.searchPhotos.mockResolvedValue({
      results: [{ id: 'p1', url: 'https://example.com/stock.png', source: 'unsplash' }],
    });
    return base;
  };
  const oneNeed = makeContext();

  it('does not retry a definitive error (unconfigured default)', async () => {
    const { service, aiDefaults, stockMedia } = makeRetryService();
    aiDefaults.textToImage.mockRejectedValue(
      new DefaultNotConfiguredError('text-to-image')
    );

    const response = await (service as any)._handler(oneNeed);

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(1);
    expect(stockMedia.searchPhotos).toHaveBeenCalled();
    expect(JSON.parse(response.content).assets['s1'].source).toBe('stock');
  });

  it('does not retry a non-retryable upstream error (auth)', async () => {
    const { service, aiDefaults } = makeRetryService();
    aiDefaults.textToImage.mockRejectedValue(
      new ProviderUpstreamError(
        { domain: 'media', providerId: 'openrouter', providerName: 'OpenRouter' },
        'auth',
        'bad key',
        401
      )
    );

    await (service as any)._handler(oneNeed);

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(1);
  });

  it('does not retry a budget cap', async () => {
    const { service, aiDefaults } = makeRetryService();
    aiDefaults.textToImage.mockRejectedValue(
      new BudgetExceeded('Budget exceeded', 'media', ORG_ID)
    );

    await (service as any)._handler(oneNeed);

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(1);
  });

  // KAN-2080: near the hosted cap the import is refused AFTER the provider was
  // paid. That refusal is the meter, not an upstream hiccup: retrying bills a
  // second generation, and stock/gradient writes meet the same meter.
  it('does not retry or fall back when the import is refused by the hosted quota', async () => {
    const { service, aiDefaults, fileService, stockMedia } = makeRetryService();
    fileService.importFromUrl.mockRejectedValue(
      new HttpException(
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
        402
      )
    );

    const response = await (service as any)._handler(oneNeed);

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(1);
    expect(stockMedia.searchPhotos).not.toHaveBeenCalled();
    expect(fileService.importFromUrl).toHaveBeenCalledTimes(1);
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
    const parsed = JSON.parse(response.content);
    expect(parsed.assets).toEqual({});
    expect(parsed.storageFull).toBe(true);
  });

  it('does not retry or fall back when a provider quota refuses the import', async () => {
    const { service, aiDefaults, fileService, stockMedia } = makeRetryService();
    fileService.importFromUrl.mockRejectedValue(
      new HttpException(
        'Storage quota exceeded for this provider. Free up space or increase your quota.',
        413
      )
    );

    const response = await (service as any)._handler(oneNeed);

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(1);
    expect(stockMedia.searchPhotos).not.toHaveBeenCalled();
    expect(JSON.parse(response.content).storageFull).toBe(true);
  });

  it('still falls back to stock when the import fails for a non-quota reason', async () => {
    const { service, aiDefaults, fileService, stockMedia } = makeRetryService();
    fileService.importFromUrl
      .mockRejectedValueOnce(new HttpException('Could not download the file', 422))
      .mockResolvedValue({ id: 'file-2', path: '/stock.png' });

    const response = await (service as any)._handler(oneNeed);

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(1);
    expect(stockMedia.searchPhotos).toHaveBeenCalled();
    const parsed = JSON.parse(response.content);
    expect(parsed.assets['s1'].source).toBe('stock');
    expect(parsed.storageFull).toBeUndefined();
  });

  it('retries a server-side 5xx import failure once', async () => {
    const { service, aiDefaults, fileService } = makeRetryService();
    fileService.importFromUrl.mockRejectedValue(
      new HttpException('Storage unavailable', 503)
    );

    await (service as any)._handler(oneNeed);

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(2);
  });

  it('stops at the gradient when a stock import is refused by the quota', async () => {
    const { service, aiDefaults, fileService, stockMedia } = makeRetryService();
    aiDefaults.textToImage.mockRejectedValue(
      new DefaultNotConfiguredError('text-to-image')
    );
    fileService.importFromUrl.mockRejectedValue(
      new HttpException(
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
        402
      )
    );

    const response = await (service as any)._handler(oneNeed);

    expect(stockMedia.searchPhotos).toHaveBeenCalledTimes(1);
    // The gradient write is refused by the same meter; don't attempt it.
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
    const parsed = JSON.parse(response.content);
    expect(parsed.assets).toEqual({});
    expect(parsed.storageFull).toBe(true);
  });

  it('does not start paid work when the near-cap meter has less headroom than a storable artifact', async () => {
    const { service, aiDefaults, fileService, stockMedia, storageService } =
      makeRetryService();
    storageService.hasHostedStorageHeadroom.mockResolvedValue(false);

    const response = await (service as any)._handler(oneNeed);

    expect(storageService.hasHostedStorageHeadroom).toHaveBeenCalledWith(
      ORG_ID,
      expect.any(Number)
    );
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
    expect(stockMedia.searchPhotos).not.toHaveBeenCalled();
    expect(fileService.importFromUrl).not.toHaveBeenCalled();
    const parsed = JSON.parse(response.content);
    expect(parsed.assets).toEqual({});
    expect(parsed.storageFull).toBe(true);
  });

  it('retries a retryable upstream error (rate limit) once', async () => {
    const { service, aiDefaults } = makeRetryService();
    aiDefaults.textToImage.mockRejectedValue(
      new ProviderUpstreamError(
        { domain: 'media', providerId: 'openrouter', providerName: 'OpenRouter' },
        'rate_limit',
        'slow down',
        429
      )
    );

    await (service as any)._handler(oneNeed);

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(2);
  });

  it('retries a timeout once, then lands the second attempt', async () => {
    const { service, aiDefaults, stockMedia } = makeRetryService();
    aiDefaults.textToImage
      .mockRejectedValueOnce(new Error('Asset generation timed out after 90000ms'))
      .mockResolvedValueOnce('https://example.com/img.png');

    const response = await (service as any)._handler(oneNeed);

    expect(aiDefaults.textToImage).toHaveBeenCalledTimes(2);
    expect(stockMedia.searchPhotos).not.toHaveBeenCalled();
    expect(JSON.parse(response.content).assets['s1'].source).toBe('generate');
  });
});

// Every File row this agent mints is an intermediate: it must carry the
// `aiDesigner: 'asset'` stamp (+ sessionId when the dispatch metadata carries
// one) so the library hides it and session teardown can purge it.
describe('AiDesignerAssetService intermediate stamping', () => {
  const SESSION_ID = 'sess-1';
  const withSession = (ctx: any) => ({
    ...ctx,
    metadata: { ...ctx.metadata, sessionId: SESSION_ID },
  });

  it('stamps a generated URL import with asset + session id', async () => {
    const { service, fileService } = makeService();

    await (service as any)._handler(withSession(makeContext()));

    expect(fileService.importFromUrl).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({
        url: 'https://example.com/img.png',
        aiDesigner: 'asset',
        aiDesignerSessionId: SESSION_ID,
      })
    );
  });

  it('stamps asset even when the dispatch metadata carries no session id', async () => {
    const { service, fileService } = makeService();

    await (service as any)._handler(makeContext());

    expect(fileService.importFromUrl).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({ aiDesigner: 'asset', aiDesignerSessionId: undefined })
    );
  });

  it('stamps a stock photo import', async () => {
    const { service, aiDefaults, stockMedia, fileService } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    stockMedia.searchPhotos.mockResolvedValue({
      results: [{ id: 'p1', url: 'https://example.com/stock.png', source: 'unsplash' }],
    });

    await (service as any)._handler(withSession(makeContext({
      rawInput: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [{ slotId: 's1', brief: 'mountain lake', prefer: 'stock' }],
      }),
    })));

    expect(fileService.importFromUrl).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({
        url: 'https://example.com/stock.png',
        aiDesigner: 'asset',
        aiDesignerSessionId: SESSION_ID,
      })
    );
  });

  it('stamps a stock vector import', async () => {
    const { fileService } = makeService();
    const stockMedia = {
      searchPhotos: vi.fn().mockResolvedValue({ results: [] }),
      isContentPackSource: vi.fn().mockReturnValue(false),
      searchVectors: vi.fn().mockResolvedValue({
        results: [{ id: 'vec-1', url: 'https://pixabay.example/vector.png', source: 'pixabay' }],
      }),
    };
    const vectorService = new AiDesignerAssetService(
      { textToImage: vi.fn() } as any,
      fileService as any,
      {
        getLocalAdapterForOrg: vi.fn(),
        hasHostedStorageHeadroom: vi.fn().mockResolvedValue(true),
      } as any,
      stockMedia as any
    );

    await (vectorService as any)._handler(withSession({
      raw_input: JSON.stringify({
        type: 'asset-request',
        assetNeeds: [{ slotId: 'art', brief: 'pizza doodle', prefer: 'either', kind: 'vector' }],
      }),
      metadata: { orgId: ORG_ID },
    }));

    expect(fileService.importFromUrl).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({
        url: 'https://pixabay.example/vector.png',
        aiDesigner: 'asset',
        aiDesignerSessionId: SESSION_ID,
      })
    );
  });

  it('stamps a generated data-URL import (saveGeneratedMedia metadata)', async () => {
    const { service, aiDefaults, fileService } = makeService();
    aiDefaults.textToImage.mockResolvedValue(
      `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`
    );

    await (service as any)._handler(withSession(makeContext()));

    expect(fileService.saveGeneratedMedia).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({
        metadata: { aiDesigner: 'asset', sessionId: SESSION_ID },
      })
    );
  });

  it('stamps the gradient placeholder (last-resort fallback)', async () => {
    const { service, aiDefaults, fileService } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));

    await (service as any)._handler(withSession(makeContext()));

    expect(fileService.saveGeneratedMedia).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({
        metadata: { aiDesigner: 'asset', sessionId: SESSION_ID },
      })
    );
  });
});

describe('AiDesignerAssetService storage accounting', () => {
  const dataUrl = (bytes: Buffer) =>
    `data:image/png;base64,${bytes.toString('base64')}`;

  it('checks the hosted quota with the decoded bytes before writing a data-URL asset', async () => {
    const { service, aiDefaults, storageService, adapter, fileService } =
      makeService();
    const bytes = Buffer.from('generated-asset-bytes');
    aiDefaults.textToImage.mockResolvedValue(dataUrl(bytes));

    await (service as any)._handler(makeContext());

    expect(storageService.assertWithinQuota).toHaveBeenCalledWith(
      ORG_ID,
      bytes.length
    );
    expect(
      storageService.assertWithinQuota.mock.invocationCallOrder[0]
    ).toBeLessThan(adapter.writeBuffer.mock.invocationCallOrder[0]);
    expect(fileService.saveGeneratedMedia).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({ fileSize: bytes.length })
    );
  });

  it('refuses an over-quota data-URL asset before writing it', async () => {
    const { service, aiDefaults, storageService, adapter, fileService } =
      makeService();
    aiDefaults.textToImage.mockResolvedValue(dataUrl(Buffer.from('asset')));
    storageService.assertWithinQuota.mockRejectedValue(
      new HttpException('Hosted storage limit reached.', 402)
    );

    await (service as any)._handler(makeContext());

    expect(adapter.writeBuffer).not.toHaveBeenCalled();
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
  });

  it('removes the written asset object when its File row cannot be saved', async () => {
    const { service, aiDefaults, adapter, fileService } = makeService();
    aiDefaults.textToImage.mockResolvedValue(dataUrl(Buffer.from('asset')));
    fileService.saveGeneratedMedia.mockRejectedValueOnce(new Error('db down'));

    await (service as any)._handler(makeContext());

    expect(adapter.removeFile).toHaveBeenCalledWith('/fallback.png');
  });

  it('checks the quota with the gradient bytes before writing the last-resort fallback', async () => {
    const { service, aiDefaults, storageService, adapter } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));

    await (service as any)._handler(makeContext());

    const gradientBytes = storageService.assertWithinQuota.mock.calls[0]?.[1];
    expect(gradientBytes).toBeGreaterThan(0);
    expect(
      storageService.assertWithinQuota.mock.invocationCallOrder[0]
    ).toBeLessThan(adapter.writeBuffer.mock.invocationCallOrder[0]);
  });

  it('removes the gradient object when its File row cannot be saved', async () => {
    const { service, aiDefaults, adapter, fileService } = makeService();
    aiDefaults.textToImage.mockRejectedValue(new Error('provider down'));
    fileService.saveGeneratedMedia.mockRejectedValue(new Error('db down'));

    await (service as any)._handler(makeContext());

    expect(adapter.removeFile).toHaveBeenCalledWith('/fallback.png');
  });
});
