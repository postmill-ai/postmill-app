import type { DesignerDoc } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import type { Brand, BrandAsset } from '@postmill-ai/frontend/components/settings/brand/use-brands';
import type { BackgroundRemovalAsset } from './background-removal';
import { renderOutputWithFallback } from './export-format';
import { readErrorMessage } from './read-error-message';
import { stickerExportOutput, type StickerSettings } from './sticker-preset';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const saveStickerToBrand = async ({
  fetch,
  doc,
  asset,
  settings,
  brand,
  render = renderOutputWithFallback,
}: {
  fetch: FetchLike;
  doc: DesignerDoc;
  asset: BackgroundRemovalAsset;
  settings: StickerSettings;
  brand: Pick<Brand, 'id' | 'assets'>;
  render?: typeof renderOutputWithFallback;
}): Promise<BrandAsset & { fileId: string }> => {
  const output = stickerExportOutput(asset, settings);
  const { blob } = await render(doc, output, 'transparent', 1, 1, fetch);
  const form = new FormData();
  form.append('file', blob, 'sticker.png');
  const uploadResponse = await fetch('/files/upload-simple', { method: 'POST', body: form });
  if (!uploadResponse.ok) {
    throw new Error(await readErrorMessage(uploadResponse, 'Could not upload the sticker.'));
  }
  const uploaded = await uploadResponse.json() as { id?: string; path?: string };
  if (!uploaded.id || !uploaded.path) throw new Error('Could not upload the sticker.');

  const sticker: BrandAsset & { fileId: string } = {
    fileId: uploaded.id,
    url: uploaded.path,
    caption: 'Sticker',
    kind: 'sticker',
  };
  const brandResponse = await fetch(`/brands/${brand.id}`, {
    method: 'PUT',
    body: JSON.stringify({ assets: [...(brand.assets || []), sticker] }),
  });
  if (!brandResponse.ok) {
    throw new Error(await readErrorMessage(brandResponse, 'Could not save the sticker to this Brand Kit.'));
  }
  return sticker;
};
