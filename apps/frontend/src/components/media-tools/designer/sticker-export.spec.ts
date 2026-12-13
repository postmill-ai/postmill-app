import { describe, expect, it, vi } from 'vitest';
import type { DesignerDoc } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { saveStickerToBrand } from './sticker-export';
import { DEFAULT_STICKER_SETTINGS } from './sticker-preset';

const doc = { version: 17, mode: 'image', outputs: [] } as DesignerDoc;
const asset = { url: '/cutout.png', fileId: 'cutout-file', naturalWidth: 100, naturalHeight: 80 };
const render = vi.fn(async () => ({
  blob: new Blob(['png'], { type: 'image/png' }),
  usedFormat: 'transparent' as const,
  usedQuality: 1,
  usedScale: 1,
}));

describe('saveStickerToBrand', () => {
  it('renders a transparent cutout, uploads an ordinary File, and appends a sticker asset', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'sticker-file', path: '/sticker.png' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    const brand = {
      id: 'brand-1',
      assets: [{ fileId: 'reference-file', url: '/reference.png', caption: 'Reference' }],
    };

    await expect(saveStickerToBrand({
      fetch, doc, asset, settings: DEFAULT_STICKER_SETTINGS, brand, render,
    })).resolves.toEqual({
      fileId: 'sticker-file', url: '/sticker.png', caption: 'Sticker', kind: 'sticker',
    });

    expect(render).toHaveBeenCalledWith(
      doc,
      expect.objectContaining({ background: '#ffffff00', children: [expect.objectContaining({ src: '/cutout.png' })] }),
      'transparent', 1, 1, fetch,
    );
    const [uploadPath, uploadInit] = fetch.mock.calls[0];
    expect(uploadPath).toBe('/files/upload-simple');
    expect(uploadInit.method).toBe('POST');
    expect((uploadInit.body as FormData).get('internal')).toBeNull();
    expect(fetch.mock.calls[1][0]).toBe('/brands/brand-1');
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
      assets: [
        brand.assets[0],
        { fileId: 'sticker-file', url: '/sticker.png', caption: 'Sticker', kind: 'sticker' },
      ],
    });
  });

  it('does not report success when the Brand Kit update fails', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'sticker-file', path: '/sticker.png' }) })
      .mockResolvedValueOnce({ ok: false, json: async () => ({ message: 'Read only' }) });

    await expect(saveStickerToBrand({
      fetch,
      doc,
      asset,
      settings: DEFAULT_STICKER_SETTINGS,
      brand: { id: 'brand-1', assets: [] },
      render,
    })).rejects.toThrow('Read only');
  });
});
