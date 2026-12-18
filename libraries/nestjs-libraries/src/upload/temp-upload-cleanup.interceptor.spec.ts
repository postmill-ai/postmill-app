import { BadRequestException, ExecutionContext } from '@nestjs/common';
import { mkdtemp, rm, writeFile, access } from 'fs/promises';
import { tmpdir } from 'os';
import * as path from 'path';
import { lastValueFrom, of, throwError } from 'rxjs';
import { TempUploadCleanupInterceptor } from './temp-upload-cleanup.interceptor';

const contextFor = (file?: { path?: string }) =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ file }) }),
  }) as unknown as ExecutionContext;

const exists = (filePath: string) =>
  access(filePath).then(
    () => true,
    () => false
  );

describe('TempUploadCleanupInterceptor', () => {
  let dir: string;
  const interceptor = new TempUploadCleanupInterceptor();

  const spool = async (name = 'spool') => {
    const filePath = path.join(dir, name);
    await writeFile(filePath, 'spooled upload');
    return filePath;
  };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'upload-cleanup-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('deletes the spooled file when a param pipe rejects the upload', async () => {
    const filePath = await spool();
    const error = new BadRequestException('Unsupported file type');

    const result = interceptor.intercept(contextFor({ path: filePath }), {
      handle: () => throwError(() => error),
    });

    await expect(lastValueFrom(result)).rejects.toBe(error);
    await expect(exists(filePath)).resolves.toBe(false);
  });

  it('rethrows the original error when the spooled file is already gone', async () => {
    const filePath = await spool();
    await rm(filePath);
    const error = new BadRequestException('Invalid file upload.');

    const result = interceptor.intercept(contextFor({ path: filePath }), {
      handle: () => throwError(() => error),
    });

    await expect(lastValueFrom(result)).rejects.toBe(error);
  });

  it('rethrows the original error when no file was spooled', async () => {
    const error = new BadRequestException('Undeclared body field');

    const result = interceptor.intercept(contextFor(), {
      handle: () => throwError(() => error),
    });

    await expect(lastValueFrom(result)).rejects.toBe(error);
  });

  it('rethrows for a path outside the OS temp dir', async () => {
    const outside = path.join(tmpdir(), '..', 'postmill-upload-cleanup-outside');
    const error = new BadRequestException('Invalid file upload.');

    const result = interceptor.intercept(contextFor({ path: outside }), {
      handle: () => throwError(() => error),
    });

    await expect(lastValueFrom(result)).rejects.toBe(error);
  });

  it('does not delete on success — the handler owns success cleanup', async () => {
    const filePath = await spool();

    const result = interceptor.intercept(contextFor({ path: filePath }), {
      handle: () => of({ ok: true }),
    });

    await expect(lastValueFrom(result)).resolves.toEqual({ ok: true });
    await expect(exists(filePath)).resolves.toBe(true);
  });
});
