import { beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { materializeDesignerInlineAssets } from './design-inline-assets';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const png = (size: number, fill = 1) =>
  `data:image/png;base64,${Buffer.alloc(size, fill).toString('base64')}`;

// Noise does not compress, so the encoded data URL clears MAX_INLINE_SRC_LEN.
const makeTiff = async (width = 300, height = 300) => {
  let seed = 1;
  const pixels = Buffer.alloc(width * height * 3);
  for (let i = 0; i < pixels.length; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    pixels[i] = seed >>> 24;
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .tiff({ compression: 'none' })
    .toBuffer();
};

const tiffDataUrl = (buffer: Buffer) =>
  `data:image/tiff;base64,${buffer.toString('base64')}`;

const withDimensionsOverPixelLimit = (buffer: Buffer) => {
  const ifd = buffer.readUInt32LE(4);
  const entries = buffer.readUInt16LE(ifd);
  for (let i = 0; i < entries; i++) {
    const offset = ifd + 2 + i * 12;
    const tag = buffer.readUInt16LE(offset);
    if (tag === 256) buffer.writeUInt32LE(30_000, offset + 8);
    if (tag === 257) buffer.writeUInt32LE(30_000, offset + 8);
  }
  return buffer;
};

const makeMocks = () => {
  const fileService = {
    findInlineAssetByHash: vi.fn(),
    saveGeneratedMedia: vi.fn(),
    deleteFile: vi.fn().mockResolvedValue(undefined),
  };
  const adapter = {
    writeBuffer: vi.fn().mockResolvedValue('/uploads/org-1/inline.png'),
    removeFile: vi.fn().mockResolvedValue(undefined),
  };
  const storageService = {
    getLocalAdapterForOrg: vi.fn().mockResolvedValue(adapter),
  };
  fileService.findInlineAssetByHash.mockResolvedValue(null);
  fileService.saveGeneratedMedia.mockResolvedValue({
    id: 'file-1',
    path: '/uploads/org-1/inline.png',
  });
  return { fileService, storageService, adapter };
};

describe('materializeDesignerInlineAssets', () => {
  beforeEach(() => vi.clearAllMocks());

  it('replaces large raster sources and reuses one File for repeated payloads', async () => {
    const { fileService, storageService, adapter } = makeMocks();
    const source = png(300_000);
    const doc = {
      outputs: [{
        children: [{ id: 'one', src: source }],
        pages: [{ children: [{ id: 'two', src: source }] }],
      }],
    };

    const result = await materializeDesignerInlineAssets(
      'org-1', doc, fileService as never, storageService as never
    );

    expect(result.createdFileIds).toEqual(['file-1']);
    expect(adapter.writeBuffer).toHaveBeenCalledTimes(1);
    expect(fileService.saveGeneratedMedia).toHaveBeenCalledTimes(1);
    expect(fileService.saveGeneratedMedia).toHaveBeenCalledWith('org-1', expect.objectContaining({
      metadata: expect.objectContaining({
        internal: 'design-asset',
        source: 'designer-inline',
        designerInlineSha256: expect.any(String),
      }),
    }));
    expect(result.doc).toMatchObject({
      outputs: [{
        children: [{ id: 'one', src: '/uploads/org-1/inline.png', fileId: 'file-1' }],
        pages: [{ children: [{ id: 'two', src: '/uploads/org-1/inline.png', fileId: 'file-1' }] }],
      }],
    });
    expect(doc.outputs[0].children[0].src).toBe(source);

    fileService.findInlineAssetByHash.mockResolvedValue({
      id: 'file-1', path: '/uploads/org-1/inline.png',
    });
    const second = await materializeDesignerInlineAssets(
      'org-1', doc, fileService as never, storageService as never
    );
    expect(second.createdFileIds).toEqual([]);
    expect(adapter.writeBuffer).toHaveBeenCalledTimes(1);
  });

  it('converts an inline TIFF source to a PNG File row', async () => {
    const { fileService, storageService, adapter } = makeMocks();
    const source = tiffDataUrl(await makeTiff());
    expect(source.length).toBeGreaterThan(262_144);

    const result = await materializeDesignerInlineAssets(
      'org-1',
      { outputs: [{ children: [{ id: 'one', src: source }] }] },
      fileService as never,
      storageService as never
    );

    expect(adapter.writeBuffer).toHaveBeenCalledTimes(1);
    const [bytes, mime] = adapter.writeBuffer.mock.calls[0];
    expect(mime).toBe('image/png');
    expect(Buffer.from(bytes).subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(fileService.saveGeneratedMedia).toHaveBeenCalledWith('org-1', expect.objectContaining({
      name: expect.stringMatching(/^designer-inline-[a-f0-9]{16}\.png$/),
      type: 'image',
      fileSize: Buffer.from(bytes).length,
      metadata: expect.objectContaining({
        source: 'designer-inline',
        mime: 'image/png',
      }),
    }));
    expect(result.createdFileIds).toEqual(['file-1']);
    expect(result.doc).toMatchObject({
      outputs: [{ children: [{ id: 'one', src: '/uploads/org-1/inline.png', fileId: 'file-1' }] }],
    });
  });

  it('converts TIFF bytes even when the data URL declares another mime', async () => {
    const { fileService, storageService, adapter } = makeMocks();
    const source = `data:image/png;base64,${(await makeTiff()).toString('base64')}`;

    await materializeDesignerInlineAssets(
      'org-1',
      { outputs: [{ children: [{ src: source }] }] },
      fileService as never,
      storageService as never
    );

    const [bytes, mime] = adapter.writeBuffer.mock.calls[0];
    expect(mime).toBe('image/png');
    expect(Buffer.from(bytes).subarray(0, 8)).toEqual(PNG_SIGNATURE);
  });

  it('rejects an oversize inline TIFF without storing it', async () => {
    const { fileService, storageService, adapter } = makeMocks();
    const source = tiffDataUrl(withDimensionsOverPixelLimit(await makeTiff()));
    expect(source.length).toBeGreaterThan(262_144);

    await expect(materializeDesignerInlineAssets(
      'org-1',
      { outputs: [{ children: [{ src: source }] }] },
      fileService as never,
      storageService as never
    )).rejects.toThrow('An inline design image is invalid or too large');

    expect(adapter.writeBuffer).not.toHaveBeenCalled();
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
  });

  it('reuses an existing content hash without writing or creating a File', async () => {
    const { fileService, storageService, adapter } = makeMocks();
    fileService.findInlineAssetByHash.mockResolvedValue({
      id: 'existing', path: '/uploads/org-1/existing.webp',
    });
    const source = `data:image/webp;base64,${Buffer.alloc(300_000).toString('base64')}`;
    const result = await materializeDesignerInlineAssets(
      'org-1',
      { outputs: [{ tracks: [{ clips: [{ src: source }] }] }] },
      fileService as never,
      storageService as never
    );

    expect(result.createdFileIds).toEqual([]);
    expect(adapter.writeBuffer).not.toHaveBeenCalled();
    expect(result.doc).toMatchObject({
      outputs: [{ tracks: [{ clips: [{ src: '/uploads/org-1/existing.webp', fileId: 'existing' }] }] }],
    });
  });

  it('leaves small raster and SVG sources unchanged', async () => {
    const { fileService, storageService } = makeMocks();
    const raster = png(100);
    const svg = `data:image/svg+xml,${encodeURIComponent('<svg>'.repeat(100_000))}`;
    const doc = { outputs: [{ children: [{ src: raster }, { src: svg }] }] };
    const result = await materializeDesignerInlineAssets(
      'org-1', doc, fileService as never, storageService as never
    );
    expect(result.doc).toEqual(doc);
    expect(result.createdFileIds).toEqual([]);
    expect(fileService.findInlineAssetByHash).not.toHaveBeenCalled();
  });

  it('removes a stored object when creating its File row fails', async () => {
    const { fileService, storageService, adapter } = makeMocks();
    fileService.saveGeneratedMedia.mockRejectedValue(new Error('database unavailable'));
    await expect(materializeDesignerInlineAssets(
      'org-1',
      { outputs: [{ children: [{ src: png(300_000) }] }] },
      fileService as never,
      storageService as never
    )).rejects.toThrow('database unavailable');
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org-1/inline.png');
  });

  it('cleans Files created earlier in the walk when a later asset fails', async () => {
    const { fileService, storageService } = makeMocks();
    fileService.saveGeneratedMedia
      .mockResolvedValueOnce({ id: 'file-1', path: '/uploads/org-1/inline.png' })
      .mockRejectedValueOnce(new Error('second insert failed'));
    await expect(materializeDesignerInlineAssets(
      'org-1',
      { outputs: [{ children: [{ src: png(300_000, 1) }, { src: png(300_000, 2) }] }] },
      fileService as never,
      storageService as never
    )).rejects.toThrow('second insert failed');
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'file-1');
  });
});
