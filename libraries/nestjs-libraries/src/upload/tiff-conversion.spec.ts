import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import {
  TIFF_CONVERSION_LIMIT_INPUT_PIXELS,
  convertTiffToPng,
  getTiffPageCount,
} from './tiff-conversion';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Two 3×2 grayscale pages, built as a baseline TIFF so we can assert that only
// page 1 is decoded.
const MULTI_PAGE_TIFF = Buffer.from(
  'SUkqAAgAAAAKAAABAwABAAAAAwAAAAEBAwABAAAAAgAAAAIBAwABAAAACAAAAAMBAwABAAAAAQAAAAYBAwABAAAAAQAAABEBBAABAAAABAEAABUBAwABAAAAAQAAABYBAwABAAAAAgAAABcBBAABAAAABgAAABwBAwABAAAAAQAAAIYAAAAKAAABAwABAAAAAwAAAAEBAwABAAAAAgAAAAIBAwABAAAACAAAAAMBAwABAAAAAQAAAAYBAwABAAAAAQAAABEBBAABAAAACgEAABUBAwABAAAAAQAAABYBAwABAAAAAgAAABcBBAABAAAABgAAABwBAwABAAAAAQAAAAAAAAAAQIDA4P8KFB4oMjw=',
  'base64'
);

const makeTiff = (width = 37, height = 21) =>
  sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 10, g: 20, b: 30, alpha: 1 },
    },
  })
    .tiff()
    .toBuffer();

const withDimensionsOverPixelLimit = async () => {
  const buffer = await makeTiff();
  const ifd = buffer.readUInt32LE(4);
  const entries = buffer.readUInt16LE(ifd);
  for (let i = 0; i < entries; i++) {
    const offset = ifd + 2 + i * 12;
    const tag = buffer.readUInt16LE(offset);
    if (tag === 256) buffer.writeUInt16LE(30_000, offset + 8);
    if (tag === 257) buffer.writeUInt16LE(30_000, offset + 8);
  }
  return buffer;
};

describe('convertTiffToPng', () => {
  it('converts a TIFF to PNG and reports its dimensions', async () => {
    const result = await convertTiffToPng(await makeTiff());

    expect(result.data.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(result.width).toBe(37);
    expect(result.height).toBe(21);
    expect(await sharp(result.data).metadata()).toMatchObject({
      format: 'png',
      width: 37,
      height: 21,
    });
  });

  it('stores only the first page of a multi-page TIFF', async () => {
    const result = await convertTiffToPng(MULTI_PAGE_TIFF);

    expect(result.width).toBe(3);
    expect(result.height).toBe(2);
    expect(await sharp(result.data, { pages: -1 }).metadata()).toMatchObject({
      format: 'png',
      width: 3,
      height: 2,
    });
  });

  it('reports the page count without decoding the raster', async () => {
    expect(await getTiffPageCount(await makeTiff())).toBe(1);
    expect(await getTiffPageCount(MULTI_PAGE_TIFF)).toBe(2);
    await expect(getTiffPageCount(Buffer.from('not a tiff'))).rejects.toThrow(
      /unsupported image format/i,
    );
  });

  it('rejects a TIFF above the shared pixel limit', async () => {
    expect(TIFF_CONVERSION_LIMIT_INPUT_PIXELS).toBe(268_402_689);
    await expect(convertTiffToPng(await withDimensionsOverPixelLimit()))
      .rejects.toThrow(/pixel limit/i);
  });

  it('rejects bytes that are not a TIFF', async () => {
    await expect(convertTiffToPng(Buffer.from('not a tiff')))
      .rejects.toThrow(/unsupported image format/i);
  });
});
