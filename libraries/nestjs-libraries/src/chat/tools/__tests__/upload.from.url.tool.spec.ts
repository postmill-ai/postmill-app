import 'reflect-metadata';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Readable } from 'stream';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { UploadFromUrlTool } from '../upload.from.url.tool';
import { executeTool, makeOrganization, makeUser } from './tool-test.harness';

// Run the real capped reader, but at a tiny byte cap so the over-cap case does
// not stream half a gigabyte of fixtures through the shared test worker. The
// tool must still pass its production 512 MB cap — asserted below.
const capOverride = vi.hoisted(() => ({
  bytes: undefined as number | undefined,
}));

vi.mock(
  '@postmill-ai/nestjs-libraries/utils/capped-stream',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@postmill-ai/nestjs-libraries/utils/capped-stream')
      >();
    return {
      ...actual,
      readResponseCapped: vi.fn(
        (
          res: Parameters<typeof actual.readResponseCapped>[0],
          maxBytes: number,
          reason?: string,
        ) =>
          actual.readResponseCapped(
            res,
            capOverride.bytes ?? maxBytes,
            reason,
          ),
      ),
    };
  },
);

describe('UploadFromUrlTool', () => {
  const org = makeOrganization();
  const user = makeUser();

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    capOverride.bytes = undefined;
  });

  it('rejects an oversized declared content-length without buffering the body', async () => {
    const arrayBuffer = vi.fn();
    const response = {
      ok: true,
      headers: new Headers({
        'content-length': String(600 * 1024 * 1024), // 600 MB > 512 MB cap
      }),
      arrayBuffer,
    };
    // vitest.setup routes undici.fetch (and thus safeFetch) to globalThis.fetch.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const storageService = { getLocalAdapterForOrg: vi.fn() };
    const fileService = { saveFile: vi.fn() };
    const tool = new UploadFromUrlTool(fileService as any, storageService as any);

    const result = await executeTool(tool, {
      inputData: { url: 'https://example.com/huge.mp4' },
      organization: org,
      user,
      access: { mode: 'user' },
    });

    expect(result).toEqual({ error: 'File exceeds the 512 MB upload limit' });
    // Rejected before reading the body or touching storage.
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
  });

  it('aborts an over-cap chunked response before buffering the whole body', async () => {
    // The mocked reader keeps its real byte accounting but trips at 250 bytes,
    // so this case cannot buffer anything close to the real 512 MB cap.
    capOverride.bytes = 250;
    const CHUNK = Buffer.alloc(100, 7);
    let produced = 0;
    async function* source() {
      for (let i = 0; i < 40; i++) {
        // 40 × 100 B with no content-length to pre-check.
        produced += CHUNK.length;
        yield CHUNK;
      }
    }
    const arrayBuffer = vi.fn();
    const response = {
      ok: true,
      headers: new Headers(), // chunked: no content-length
      // hwm 1 keeps the fixture from eagerly buffering the whole generator.
      body: Readable.from(source(), { highWaterMark: 1 }),
      arrayBuffer,
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const storageService = { getLocalAdapterForOrg: vi.fn() };
    const fileService = { saveFile: vi.fn() };
    const tool = new UploadFromUrlTool(fileService as any, storageService as any);

    const result = await executeTool(tool, {
      inputData: { url: 'https://example.com/huge.mp4' },
      organization: org,
      user,
      access: { mode: 'user' },
    });

    expect(result).toEqual({ error: 'File exceeds the 512 MB upload limit' });
    // The tool asks the shared reader for its real 512 MB cap.
    expect(readResponseCapped).toHaveBeenCalledWith(
      response,
      512 * 1024 * 1024,
      'File exceeds the 512 MB upload limit',
    );
    // The reader aborts within a chunk or two of the cap, never pulling the
    // whole body.
    expect(produced).toBeLessThanOrEqual(250 + 3 * CHUNK.length);
    expect(produced).toBeLessThan(40 * CHUNK.length);
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
  });

  it('throws via parseOrg when the org context has no id (fail-closed) and never fetches or stores', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const storageService = { getLocalAdapterForOrg: vi.fn() };
    const fileService = { saveFile: vi.fn() };
    const tool = new UploadFromUrlTool(fileService as any, storageService as any);

    await expect(
      executeTool(tool, {
        inputData: { url: 'https://example.com/pic.png' },
        organization: { name: 'No Id Org' }, // missing id
        user,
        access: { mode: 'user' },
      })
    ).rejects.toThrow('Organization context missing id');

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
  });

  it('mints a content-pack asset by id instead of fetching its preview URL', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const fileService = {
      saveFile: vi.fn(),
      importFromUrl: vi
        .fn()
        .mockResolvedValue({ id: 'file-9', path: '/file-9.png' }),
    };
    const storageService = { getLocalAdapterForOrg: vi.fn() };
    const stockMediaService = {
      isContentPackSource: vi.fn().mockReturnValue(true),
      importContentPackAsset: vi.fn().mockResolvedValue({
        url: 'https://licensed.vecteezy.example/a.svg',
        capability: 'vectors',
        attribution: { requiresAttribution: true },
      }),
    };
    const tool = new UploadFromUrlTool(
      fileService as any,
      storageService as any,
      stockMediaService as any
    );

    const result = await executeTool(tool, {
      inputData: {
        stockId: 'asset-1',
        stockSource: 'vecteezy',
        stockType: 'vector',
      },
      organization: org,
      user,
      access: { mode: 'user' },
    });

    expect(stockMediaService.importContentPackAsset).toHaveBeenCalledWith(
      org.id,
      'vecteezy',
      'asset-1',
      'vector'
    );
    expect(fileService.importFromUrl).toHaveBeenCalledWith(
      org.id,
      expect.objectContaining({
        url: 'https://licensed.vecteezy.example/a.svg',
        source: 'vecteezy',
        attribution: { requiresAttribution: true },
        rasterizeSvg: true,
      })
    );
    // The preview URL is never fetched or stored.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(result).toEqual({ id: 'file-9', path: '/file-9.png' });
  });

  it('rejects a stock attachment whose source is not a content pack', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const fileService = { saveFile: vi.fn(), importFromUrl: vi.fn() };
    const storageService = { getLocalAdapterForOrg: vi.fn() };
    const stockMediaService = {
      isContentPackSource: vi.fn().mockReturnValue(false),
      importContentPackAsset: vi.fn(),
    };
    const tool = new UploadFromUrlTool(
      fileService as any,
      storageService as any,
      stockMediaService as any
    );

    await expect(
      executeTool(tool, {
        inputData: { stockId: 'asset-1', stockSource: 'not-a-pack' },
        organization: org,
        user,
        access: { mode: 'user' },
      })
    ).rejects.toThrow('Unknown content pack source');

    expect(stockMediaService.importContentPackAsset).not.toHaveBeenCalled();
    expect(fileService.importFromUrl).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
