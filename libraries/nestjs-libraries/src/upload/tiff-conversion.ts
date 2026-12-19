import sharp from 'sharp';

/**
 * Single decode ceiling for TIFF→PNG conversion. Sharp's own default is what
 * every other sharp call in the upload path uses, so keep the shared constant
 * equal to it: the store-time converter (#1434) and the KAN-998 backfill must
 * pass the same `limitInputPixels` rather than each defining their own.
 */
export const TIFF_CONVERSION_LIMIT_INPUT_PIXELS = 268_402_689;

export interface ConvertedPng {
  data: Buffer;
  width: number;
  height: number;
}

/**
 * Read the TIFF header without decoding the raster and return how many pages
 * the file contains. Throws when the bytes are not a TIFF or the image exceeds
 * {@link TIFF_CONVERSION_LIMIT_INPUT_PIXELS}. Sharp reports the full page count
 * even when `pages: 1` limits decoding.
 */
export async function getTiffPageCount(input: Buffer): Promise<number> {
  const metadata = await sharp(input, {
    pages: 1,
    limitInputPixels: TIFF_CONVERSION_LIMIT_INPUT_PIXELS,
  }).metadata();
  if (metadata.format !== 'tiff') {
    throw new Error(`Expected a TIFF image, got ${metadata.format ?? 'unknown'}`);
  }
  return metadata.pages && metadata.pages > 1 ? metadata.pages : 1;
}

/**
 * Convert the first page of a TIFF buffer to PNG. Throws when the bytes are not
 * a decodable TIFF or exceed {@link TIFF_CONVERSION_LIMIT_INPUT_PIXELS}; callers
 * decide whether that leaves a row untouched (the backfill) or returns a 4xx
 * (the store path).
 */
export async function convertTiffToPng(input: Buffer): Promise<ConvertedPng> {
  const image = sharp(input, {
    // A TIFF can be multi-page; only the first page is ever displayed.
    pages: 1,
    limitInputPixels: TIFF_CONVERSION_LIMIT_INPUT_PIXELS,
  });
  const source = await image.metadata();
  if (source.format !== 'tiff') {
    throw new Error(`Expected a TIFF image, got ${source.format ?? 'unknown'}`);
  }
  const { data, info } = await image.png().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
