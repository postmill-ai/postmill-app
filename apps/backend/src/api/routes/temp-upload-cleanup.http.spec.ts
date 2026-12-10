import 'reflect-metadata';
import { Controller, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readdirSync, rmSync } from 'fs';
import * as path from 'path';

// Spool into a private temp dir: the controllers compute their spool dir from
// os.tmpdir() at import time, so TMPDIR must be set before they load.
const { spoolRoot, originalTmpdir } = vi.hoisted(() => {
  const fs = process.getBuiltinModule('fs') as typeof import('fs');
  const os = process.getBuiltinModule('os') as typeof import('os');
  const p = process.getBuiltinModule('path') as typeof import('path');
  const originalTmpdir = process.env.TMPDIR;
  const spoolRoot = fs.realpathSync(fs.mkdtempSync(p.join(os.tmpdir(), 'kan771-')));
  process.env.TMPDIR = spoolRoot;
  return { spoolRoot, originalTmpdir };
});

import { FilesController } from './files.controller';
import { DesignController } from './design.controller';
import { FederationController } from './federation.controller';
import { UploadServerBodyDto } from '@postmill-ai/nestjs-libraries/dtos/file/upload.server.dto';

// The production build emits design:paramtypes (tsc); vitest's esbuild does not,
// so restore the body DTO type the global ValidationPipe validates against.
Reflect.defineMetadata(
  'design:paramtypes',
  [Object, Object, UploadServerBodyDto],
  FilesController.prototype,
  'uploadServer'
);

@Controller('/files')
class TestFilesController extends FilesController {
  constructor() {
    super({} as any, {} as any, {} as any, {} as any, {} as any);
  }
}

@Controller('/media/designs')
class TestDesignController extends DesignController {
  constructor() {
    super(
      {} as any, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, {} as any, {} as any, {} as any
    );
  }
}

const federationService = { installTemplate: vi.fn() };
@Controller('/federation')
class TestFederationController extends FederationController {
  constructor() {
    super(federationService as any);
  }
}

// 1×1 PNG: passes CustomFileValidationPipe so the @Body() pipe runs next.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

const spooled = () => {
  try {
    return readdirSync(path.join(spoolRoot, 'postmill-uploads'));
  } catch {
    return [];
  }
};

describe('disk-spooled uploads rejected before the handler (KAN-771)', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [TestFilesController, TestDesignController, TestFederationController],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use((req: any, _res: any, next: () => void) => {
      req.org = { id: 'org-1' };
      req.user = { id: 'user-1' };
      next();
    });
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true })
    );
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  });

  afterAll(async () => {
    await app.close();
    if (originalTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmpdir;
    rmSync(spoolRoot, { recursive: true, force: true });
  });

  const post = (
    url: string,
    file: Buffer,
    name: string,
    fields: Record<string, string> = {},
    headers: Record<string, string> = {}
  ) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    form.append('file', new Blob([file]), name);
    return fetch(`${baseUrl}${url}`, { method: 'POST', body: form, headers });
  };

  it('/files/upload-server: an undeclared body field 400s and leaves no spool file', async () => {
    const res = await post('/files/upload-server', PNG, 'a.png', { evil: '1' });
    expect(res.status).toBe(400);
    expect(spooled()).toEqual([]);
  });

  it('/media/designs/import: a rejected file type 400s and leaves no spool file', async () => {
    const res = await post('/media/designs/import', Buffer.from('not a design'), 'a.txt');
    expect(res.status).toBe(400);
    expect(spooled()).toEqual([]);
  });

  it('/federation/install-template: a missing token 401s and leaves no spool file', async () => {
    const res = await post('/federation/install-template', Buffer.from('{}'), 't.json');
    expect(res.status).toBe(401);
    expect(federationService.installTemplate).not.toHaveBeenCalled();
    expect(spooled()).toEqual([]);
  });
});
