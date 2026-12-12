import { describe, expect, it, vi } from 'vitest';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { PassThrough } from 'stream';
import path from 'path';
import { BadRequestException } from '@nestjs/common';
import {
  OrgPortabilityController,
  OrgPortabilityDownloadController,
} from './org-portability.controller';

const downloadResponse = () => {
  const res = new PassThrough({ highWaterMark: 1024 }) as any;
  res.set = vi.fn();
  res.on('error', () => {});
  return res;
};

describe('OrgPortabilityController', () => {
  it('delegates owner-only export creation and download issuance', async () => {
    const service = {
      createExport: vi.fn(async () => ({ id: 'job-1' })),
      listJobs: vi.fn(),
      getJob: vi.fn(),
      issueDownload: vi.fn(async () => ({ url: '/org-portability/download/token' })),
    };
    const controller = new OrgPortabilityController(service as any);
    const user = { id: 'owner-1' } as any;
    const organization = { id: 'org-1' } as any;

    await controller.createExport(user, organization, { passphrase: 'owner passphrase' });
    expect(service.createExport).toHaveBeenCalledWith('org-1', 'owner-1', 'owner passphrase');
    await controller.issueDownload(user, organization, 'job-1');
    expect(service.issueDownload).toHaveBeenCalledWith('org-1', 'owner-1', 'job-1');
  });

  it('rejects malformed public download tokens before consuming them', async () => {
    const service = { consumeDownload: vi.fn() };
    const controller = new OrgPortabilityDownloadController(service as any);
    await expect(controller.download('invalid', {} as any)).rejects.toBeInstanceOf(BadRequestException);
    expect(service.consumeDownload).not.toHaveBeenCalled();
  });

  it('treats a disconnected archive download as a closed response', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'postmill-download-test-'));
    const spoolPath = path.join(directory, 'archive.zip');
    writeFileSync(spoolPath, 'archive');
    const service = { consumeDownload: vi.fn(async () => ({ id: 'job-1', spoolPath })) };
    const controller = new OrgPortabilityDownloadController(service as any);
    const res = new PassThrough() as any;
    res.set = vi.fn();
    res.on('error', () => {});
    res.destroy();

    try {
      await expect(controller.download('a'.repeat(43), res)).resolves.toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('resolves when the client disconnects mid-download', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'postmill-download-test-'));
    const spoolPath = path.join(directory, 'archive.zip');
    writeFileSync(spoolPath, Buffer.alloc(4 * 1024 * 1024));
    const service = { consumeDownload: vi.fn(async () => ({ id: 'job-1', spoolPath })) };
    const controller = new OrgPortabilityDownloadController(service as any);
    const res = downloadResponse();
    res.once('data', () => res.destroy());

    try {
      await expect(controller.download('a'.repeat(43), res)).resolves.toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('still rejects when the spool file cannot be read', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'postmill-download-test-'));
    const service = { consumeDownload: vi.fn(async () => ({ id: 'job-1', spoolPath: directory })) };
    const controller = new OrgPortabilityDownloadController(service as any);
    const res = downloadResponse();
    res.resume();

    try {
      await expect(controller.download('a'.repeat(43), res)).rejects.toMatchObject({ code: 'EISDIR' });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('gives the polled jobs endpoint a budget above its 2s polling rate', () => {
    // @nestjs/throttler stores @Throttle overrides as `${THROTTLER_LIMIT}${name}`.
    const handler = OrgPortabilityController.prototype.listJobs;
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(3600);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(3_600_000);
  });

  it('keeps management authenticated and only the token download public', () => {
    const source = readFileSync(path.join(__dirname, '..', 'api.module.ts'), 'utf8');
    const authenticated = source.match(/authenticatedController = \[([\s\S]*?)\];/)?.[1] || '';
    expect(authenticated).toContain('OrgPortabilityController');
    expect(authenticated).not.toContain('OrgPortabilityDownloadController');
    expect(source).toContain('OrgPortabilityDownloadController,');
  });
});
