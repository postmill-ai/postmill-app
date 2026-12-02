import { describe, expect, it } from 'vitest';
import { fromBuffer } from './file-type.compat';

describe('file-type compatibility', () => {
  it('detects a PNG with the installed ESM file-type package', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );

    await expect(fromBuffer(png)).resolves.toMatchObject({
      ext: 'png',
      mime: 'image/png',
    });
  });
});
