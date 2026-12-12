import { describe, expect, it } from 'vitest';
import { mediaCategoryFromMime, mimeFromName } from './file.repository';

describe('mimeFromName — TIFF', () => {
  it.each(['scan.tif', 'scan.TIFF', 'scan.tiff', 'scan.Tiff'])(
    'maps %s to image/tiff',
    (name) => {
      expect(mimeFromName(name)).toBe('image/tiff');
    }
  );

  it('stores an uploaded .tif as an image, not a document', () => {
    // file-type reports ext 'tif', so CustomFileValidationPipe renames the
    // stored upload to base.tif before FileRepository.saveFile sees it.
    expect(mediaCategoryFromMime(mimeFromName('upload.tif'))).toBe('image');
  });

  it('does not claim a TIFF match for other extensions', () => {
    expect(mimeFromName('upload.exe')).toBe('application/octet-stream');
    expect(mimeFromName('upload.tif.exe')).toBe('application/octet-stream');
  });
});
