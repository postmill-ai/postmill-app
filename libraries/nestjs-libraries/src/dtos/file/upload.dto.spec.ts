import { describe, it, expect } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UploadSimpleBodyDto } from './upload.simple.dto';
import { UploadServerBodyDto } from './upload.server.dto';

/**
 * Multipart bodies are strings-only, so a client with no folder selected can
 * post the literal "undefined" (Uppy's XHRUpload appends meta fields verbatim).
 * That string passes @IsString() and then silently misses the folder lookup —
 * which also defeats per-folder storage-provider routing.
 */
describe.each([
  ['UploadSimpleBodyDto', UploadSimpleBodyDto],
  ['UploadServerBodyDto', UploadServerBodyDto],
])('%s folderId normalization', (_name, Dto) => {
  const transform = (folderId: unknown) =>
    plainToInstance(Dto as never, { folderId }) as { folderId?: string };

  it.each(['', 'undefined', 'null'])('maps %o to undefined', (input) => {
    expect(transform(input).folderId).toBeUndefined();
  });

  it('preserves a real folder id', () => {
    const dto = transform('4a1c9f2e-0000-4000-8000-000000000000');
    expect(dto.folderId).toBe('4a1c9f2e-0000-4000-8000-000000000000');
    expect(validateSync(dto as object)).toHaveLength(0);
  });

  it('passes validation when folderId is absent', () => {
    const dto = plainToInstance(Dto as never, {});
    expect(validateSync(dto as object)).toHaveLength(0);
  });
});

describe.each([
  ['UploadSimpleBodyDto', UploadSimpleBodyDto],
  ['UploadServerBodyDto', UploadServerBodyDto],
])('%s internal assets', (_name, Dto) => {
  it.each(['design-preview', 'design-asset'])('accepts the %s system-artifact stamp', (internal) => {
    const dto = plainToInstance(Dto as never, { internal });
    expect(validateSync(dto as object)).toHaveLength(0);
  });

  it('rejects arbitrary internal metadata stamps', () => {
    const dto = plainToInstance(Dto as never, { internal: 'user-content' });
    expect(validateSync(dto as object)).not.toHaveLength(0);
  });
});

describe.each([
  ['UploadSimpleBodyDto', UploadSimpleBodyDto],
  ['UploadServerBodyDto', UploadServerBodyDto],
])('%s source design metadata', (_name, Dto) => {
  it('accepts a design name up to 200 characters', () => {
    const dto = plainToInstance(Dto as never, { sourceDesignName: 'D'.repeat(200) });
    expect(validateSync(dto as object)).toHaveLength(0);
  });

  it('rejects names over 200 characters or of another type', () => {
    for (const sourceDesignName of ['D'.repeat(201), 42]) {
      const dto = plainToInstance(Dto as never, { sourceDesignName });
      expect(validateSync(dto as object)).not.toHaveLength(0);
    }
  });
});

describe('UploadSimpleBodyDto preventSave', () => {
  // Guards the sibling @Transform on the same DTO against collateral damage.
  it('coerces the multipart string "true"', () => {
    const dto = plainToInstance(UploadSimpleBodyDto, { preventSave: 'true' });
    expect(dto.preventSave).toBe(true);
  });

  it('coerces any other multipart string to false', () => {
    const dto = plainToInstance(UploadSimpleBodyDto, { preventSave: 'no' });
    expect(dto.preventSave).toBe(false);
  });
});


describe.each([
  ['UploadSimpleBodyDto', UploadSimpleBodyDto],
  ['UploadServerBodyDto', UploadServerBodyDto],
])('%s Designer export provenance', (_name, Dto) => {
  it('accepts a complete metadata triple', () => {
    const dto = plainToInstance(Dto as never, {
      designId: 'design-1',
      outputId: 'output-1',
      formatId: 'ig-portrait',
    });
    expect(validateSync(dto as object)).toHaveLength(0);
  });

  it.each([0, 1, 12])('accepts zero-based page %s from multipart data', (pageNumber) => {
    const dto = plainToInstance(Dto as never, { pageNumber: String(pageNumber) });
    expect(dto.pageNumber).toBe(pageNumber);
    expect(validateSync(dto as object)).toHaveLength(0);
  });

  it.each(['-1', '1.5', 'not-a-page'])('rejects invalid page %s', (pageNumber) => {
    const dto = plainToInstance(Dto as never, { pageNumber });
    expect(validateSync(dto as object)).not.toHaveLength(0);
  });

  it.each(['designId', 'outputId', 'formatId'])('rejects a non-string %s', (field) => {
    const dto = plainToInstance(Dto as never, { [field]: 42 });
    expect(validateSync(dto as object)).not.toHaveLength(0);
  });
});
