import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile as readDiskFile } from 'fs/promises';
import { Readable } from 'stream';
import { strFromU8, unzipSync } from 'fflate';
import sharp from 'sharp';

const redis = new Map<string, string>();
const redisSets = new Map<string, Set<string>>();
const redisExpiry = new Map<string, number>();
const dropExpiredRedisKeys = () => {
  const now = Date.now();
  for (const [key, expiresAt] of redisExpiry.entries()) {
    if (expiresAt <= now) {
      redis.delete(key);
      redisExpiry.delete(key);
    }
  }
};
const recordRedisTtl = (key: string, args: unknown[]) => {
  const exIndex = args.indexOf('EX');
  const pxIndex = args.indexOf('PX');
  if (exIndex >= 0) {
    redisExpiry.set(key, Date.now() + Number(args[exIndex + 1]) * 1000);
  } else if (pxIndex >= 0) {
    redisExpiry.set(key, Date.now() + Number(args[pxIndex + 1]));
  } else {
    redisExpiry.delete(key);
  }
};
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    get: vi.fn(async (key: string) => {
      dropExpiredRedisKeys();
      return redis.get(key) ?? null;
    }),
    set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
      dropExpiredRedisKeys();
      if (args.includes('NX') && redis.has(key)) return null;
      if (args.includes('XX') && !redis.has(key)) return null;
      redis.set(key, value);
      recordRedisTtl(key, args);
      return 'OK';
    }),
    del: vi.fn(async (key: string) => {
      const existed = redis.delete(key);
      redisExpiry.delete(key);
      return existed ? 1 : 0;
    }),
    sadd: vi.fn(async (key: string, ...members: string[]) => {
      const set = redisSets.get(key) ?? new Set<string>();
      let added = 0;
      for (const member of members) {
        if (!set.has(member)) {
          set.add(member);
          added++;
        }
      }
      redisSets.set(key, set);
      return added;
    }),
    srem: vi.fn(async (key: string, ...members: string[]) => {
      const set = redisSets.get(key);
      let removed = 0;
      for (const member of members) {
        if (set?.delete(member)) removed++;
      }
      return removed;
    }),
    smembers: vi.fn(async (key: string) => [...(redisSets.get(key) ?? [])]),
    eval: vi.fn(async (
      script: string,
      _numKeys: number,
      key: string,
      token: string,
      ...args: unknown[]
    ) => {
      dropExpiredRedisKeys();
      if (redis.get(key) !== token) return 0;
      if (script.includes("'del'")) {
        redis.delete(key);
        redisExpiry.delete(key);
        return 1;
      }
      if (script.includes("'expire'")) {
        redisExpiry.set(key, Date.now() + Number(args[0] ?? 30) * 1000);
        return 1;
      }
      return 0;
    }),
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: vi.fn(async () => undefined) },
  isInngestEnabled: vi.fn(() => true),
}));

const { mockSafeFetch } = vi.hoisted(() => ({ mockSafeFetch: vi.fn() }));
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: mockSafeFetch,
}));

import { BadRequestException, HttpException } from '@nestjs/common';
import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { DesignerDocService } from '../designer-doc/designer-doc.service';
import { DesignExportService } from '../design-export/design-export.service';
import { parsePostmillFile } from '../designer-doc/postmill-file';
import { computeMediaDraw } from '../designer-doc/media-geometry';
import { DesignBulkCreateService, DESIGN_BULK_CREATE_OPERATION } from './design-bulk-create.service';
import { IMAGE_SOURCE_MAX_BYTES } from '../image-source.limits';

const makeDoc = (): any => ({
  version: 11,
  mode: 'image',
  outputs: [{
    id: 'out-1', formatId: 'square', name: 'Square', width: 100, height: 100, background: '#ffffff',
    children: [{
      id: 'text-1', type: 'text', text: 'Hello {{name}}', x: 0, y: 0, width: 50, height: 20,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    }, {
      id: 'existing-image', type: 'image', src: 'https://cdn.example.test/existing.png',
      fileId: 'existing-file', x: 0, y: 0, width: 20, height: 20,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    }],
    pages: [{
      id: 'page-2',
      children: [{
        id: 'image-1', type: 'image', src: 'https://cdn.example.test/page-template.png',
        slot: { name: 'image', kind: 'image' },
        x: 0, y: 0, width: 50, height: 50,
        rotation: 0, opacity: 1, locked: false, hidden: false,
      }],
    }],
  }],
});

const makeService = () => {
  let fileNumber = 0;
  let renderNumber = 0;
  const job: any = {
    id: 'job-1', organizationId: 'org-1', userId: 'user-1', operation: DESIGN_BULK_CREATE_OPERATION,
    status: 'pending', inputJson: null, error: null, artifactUrl: null, folderId: null,
  };
  const renderService = {
    renderPage: vi.fn(async () => {
      renderNumber++;
      return PNG_BYTES;
    }),
    renderPageToFormat: vi.fn(async () => ({
      bytes: await sharp(PNG_BYTES).jpeg({ quality: 92 }).toBuffer(),
      mime: 'image/jpeg',
      extension: 'jpg',
    })),
  };
  const lifecycle = { createPendingJob: vi.fn(async () => ({ id: 'job-1', status: 'pending' })) };
  const SWEEP_ERROR = 'Export exceeded its wall-clock budget with no live runner';
  // The media-jobs sweep's confirm-and-fail step for `provider: design-export`
  // (which Bulk Create shares), modelled as the atomic `processing → failed`
  // claim it performs. A live runner must respect that decision.
  const sweepFail = () => {
    if (job.status !== 'processing') return false;
    job.status = 'failed';
    job.error = SWEEP_ERROR;
    return true;
  };
  let sweepAtNextWrite = false;
  // Arm the sweep so it claims the row immediately before the runner's next
  // status write — the check→write window a live job is swept in.
  const armSweep = () => {
    sweepAtNextWrite = true;
  };
  const runArmedSweep = () => {
    if (!sweepAtNextWrite) return;
    sweepAtNextWrite = false;
    sweepFail();
  };
  const aiSettings = {
    getMediaJobById: vi.fn(async () => job.organizationId === 'org-1' ? job : null),
    getMediaJobByIdUnscoped: vi.fn(async () => ({ ...job })),
    claimMediaJobStatus: vi.fn(
      async (
        _org: string,
        _id: string,
        from: string[],
        to: string,
        patch?: Record<string, unknown>
      ) => {
        runArmedSweep();

        if (!from.includes(job.status)) return 0;
        Object.assign(job, patch ?? {}, { status: to });
        return 1;
      }
    ),
    updateMediaJob: vi.fn(async (_org: string, _id: string, update: any) => {
      // The pre-fix runner changed status through this unconditional write, which
      // is exactly what let a sweep's claim be overwritten. The race tests arm the
      // sweep before the next write, so a regression back to this path turns red.
      runArmedSweep();
      if (update.status) job.status = update.status;
      Object.assign(job, update);
      return job;
    }),
  };
  const designService = {
    createDesign: vi.fn(async (_org: string, _user: string, data: any) => {
      designerDocService.validate(data.doc);
      return { id: `design-${data.doc.outputs[0].children[0].text}`, ...data };
    }),
    deleteDesign: vi.fn(async () => undefined),
    getDesign: vi.fn(async () => null),
    getTemplate: vi.fn(async () => null),
    createBatch: vi.fn(async (_org: string, _user: string, data: any) => ({ id: 'batch-1', ...data })),
    getBatchByJobId: vi.fn(async () => ({ id: 'batch-1', name: 'Launch' })),
    getBatch: vi.fn(async () => ({ id: 'batch-1', name: 'Launch', designs: [{ id: 'design-1' }] })),
    deleteBatch: vi.fn(async () => undefined),
  };
  const designerDocService = new DesignerDocService();
  vi.spyOn(designerDocService, 'validate');
  const remoteFiles = new Map<string, any>();
  const existingFile = {
    id: 'existing-file', folderId: null, path: '/uploads/org/existing.png',
    name: 'existing.png', originalName: 'existing.png', fileSize: PNG_BYTES.length,
  };
  const folderNames: Record<string, string> = {
    'folder-1': 'Campaigns',
    'batch-folder': 'Campaign (job-1)',
  };
  const fileService = {
    getFolder: vi.fn(async (_org: string, id: string) => ({
      id, name: folderNames[id] ?? id, parentId: null,
    })),
    createFolder: vi.fn(async () => ({ id: 'batch-folder' })),
    deleteFolder: vi.fn(async () => undefined),
    deleteFile: vi.fn(async () => undefined),
    getFileById: vi.fn(async (_org: string, id: string) =>
      id === existingFile.id ? existingFile : remoteFiles.get(id) ?? null
    ),
    getFileRecordsByIds: vi.fn(async (_org: string, ids: string[]) =>
      ids
        .map((id) => (id === existingFile.id ? existingFile : remoteFiles.get(id) ?? null))
        .filter(Boolean)
    ),
    getFileByPath: vi.fn(async () => null),
    saveGeneratedMedia: vi.fn(async (_org: string, data: any) => ({ id: `file-${++fileNumber}`, ...data })),
    saveMediaInformation: vi.fn(async () => ({})),
    getFilesByJobId: vi.fn(async () => [] as Array<{ id: string }>),
  };
  const writes: { bytes: Buffer; mime: string }[] = [];
  const storedObjects = new Map<string, Buffer>();
  const readFile = vi.fn(async (path: string) => {
    const stored = storedObjects.get(path);
    if (stored) return stored;
    const remote = [...remoteFiles.values()].find((file) => file.path === path);
    return remote?.bytes || PNG_BYTES;
  });
  const localAdapter = {
    readFile,
    readFileStream: vi.fn(async (path: string) =>
      Readable.from([storedObjects.get(path) ?? await readFile(path)])
    ),
    writeBuffer: vi.fn(async (bytes: Buffer, mime: string) => {
      writes.push({ bytes, mime });
      const path = `/uploads/org/artifact-${writes.length}`;
      storedObjects.set(path, bytes);
      return path;
    }),
    writeFileStream: vi.fn(async (path: string, mime: string) =>
      localAdapter.writeBuffer(await readDiskFile(path), mime)
    ),
    removeFile: vi.fn(async () => undefined),
  };
  const storageService = {
    getLocalAdapterForOrg: vi.fn(async () => localAdapter),
    resolveAdapterForFolder: vi.fn(async () => ({ readFile })),
    assertWithinQuota: vi.fn(async () => undefined),
    resolveAdapterForFolderWithConfigId: vi.fn(async () => ({
      adapter: localAdapter,
      configId: null,
    })),
    resolveAdapterForFile: vi.fn(async () => ({ adapter: localAdapter, configId: null })),
  };
  const aiMediaService = {
    saveUrlToFile: vi.fn(async (_org: string, url: string) => {
      const parsed = new URL(url);
      const name = parsed.searchParams.get('id') || parsed.pathname.split('/').pop()!.split('.')[0];
      const bytes = name.includes('landscape')
        ? LANDSCAPE_BYTES
        : name.includes('portrait')
          ? PORTRAIT_BYTES
          : PNG_BYTES;
      const file = {
        id: `remote-${name}`, folderId: null, path: `/uploads/org/remote-${name}.png`,
        name: `${name}.png`, originalName: `${name}.png`, fileSize: bytes.length, bytes,
      };
      remoteFiles.set(file.id, file);
      return { id: file.id, path: file.path };
    }),
  };
  const designExport = new DesignExportService(
    lifecycle as any,
    aiSettings as any,
    designService as any,
    designerDocService,
    fileService as any,
    storageService as any,
    { getCustomFonts: vi.fn(async () => []) } as any,
    renderService as any,
    { renderPreviewBuffer: vi.fn(async () => PNG_BYTES) } as any,
    { notify: vi.fn(async () => undefined) } as any,
  );
  const notificationService = { notify: vi.fn(async (_options: any) => undefined) };
  const service = new DesignBulkCreateService(
    renderService as any, lifecycle as any, aiSettings as any, designService as any,
    designerDocService as any, fileService as any, storageService as any, aiMediaService as any,
    designExport, notificationService as any,
  );
  return {
    service, renderService, lifecycle, aiSettings, designService, designerDocService,
    fileService, storageService, aiMediaService, writes, localAdapter, readFile, designExport,
    notificationService, job, armSweep, SWEEP_ERROR,
  };
};

/**
 * The patch a conditional terminal claim carried, or undefined when the runner
 * never claimed that outcome. Asserting on the claim (not on a bare
 * `updateMediaJob`) is what proves the status flip is conditional.
 */
const claimPatch = (aiSettings: any, to: string) =>
  aiSettings.claimMediaJobStatus.mock.calls.find(([, , , status]) => status === to)?.[4] as
    | Record<string, any>
    | undefined;

const seedPayload = (rows = [
  { name: 'Ada', image: 'https://cdn.example.test/a.png' },
  { name: 'Grace', image: 'https://cdn.example.test/b.png' },
]) => {
  redis.set('design-bulk:payload:job-1', JSON.stringify({
    organizationId: 'org-1', userId: 'user-1', nameBase: 'Campaign', batchId: 'batch-1',
    folderId: 'batch-folder', folderOwned: true, doc: makeDoc(), rows,
  }));
};

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const LANDSCAPE_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAAB/qH1jAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWP4z8DwHxkzoAsAAA8hD/E58b5bAAAAAElFTkSuQmCC',
  'base64',
);
const PORTRAIT_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAAECAYAAACk7+45AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEElEQVQImWNgYPj/H4JxMgAPIw/xT2/EuwAAAABJRU5ErkJggg==',
  'base64',
);

beforeEach(() => {
  redis.clear();
  redisSets.clear();
  redisExpiry.clear();
  vi.clearAllMocks();
  mockSafeFetch.mockReset();
  mockSafeFetch.mockImplementation(async () => new Response(PNG_BYTES));
});

describe('DesignBulkCreateService enqueue and status', () => {
  it('validates and enqueues an org-owned static batch', async () => {
    const { service, lifecycle, designerDocService, fileService, designService } = makeService();
    const rows = [{ name: 'Ada' }];
    const result = await service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows, nameBase: 'Launch', folderId: 'folder-1',
    });

    expect(result).toEqual({ id: 'job-1', status: 'pending', batchId: 'batch-1' });
    expect(designerDocService.validate).toHaveBeenCalled();
    expect(fileService.getFolder).toHaveBeenCalledWith('org-1', 'folder-1');
    expect(lifecycle.createPendingJob).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 'org-1', userId: 'user-1', operation: DESIGN_BULK_CREATE_OPERATION,
    }));
    expect(JSON.parse(redis.get('design-bulk:payload:job-1')!)).toMatchObject({
      rows,
      batchId: 'batch-1',
    });
    expect(designService.createBatch).toHaveBeenCalledWith('org-1', 'user-1', {
      name: 'Launch', jobId: 'job-1', sourceDesignId: undefined,
      sourceTemplateId: undefined, sourceName: 'Launch',
    });
    expect(inngest.send).toHaveBeenCalledWith(expect.objectContaining({
      name: 'media/design-export', data: { jobId: 'job-1' },
    }));
  });

  it('creates a dedicated batch folder when none was selected', async () => {
    const { service, aiSettings, fileService } = makeService();
    await service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], nameBase: 'Launch',
    });

    expect(fileService.createFolder).toHaveBeenCalledWith('org-1', { name: 'Launch (job-1)' });
    expect(JSON.parse(redis.get('design-bulk:payload:job-1')!).folderId).toBe('batch-folder');
    // The sweep can outlive the Redis payload; the folder must be on the row.
    expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
      folderId: 'batch-folder',
    });
  });

  it('records the auto-created folder on the job for expiry rollback', async () => {
    const { service, aiSettings } = makeService();
    await service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], nameBase: 'Launch',
    });

    expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
      inputJson: JSON.stringify({ folderId: 'batch-folder', folderOwned: true }),
    });
  });

  it('records a caller-selected folder as not owned', async () => {
    const { service, aiSettings } = makeService();
    await service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], nameBase: 'Launch', folderId: 'folder-1',
    });

    expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
      inputJson: JSON.stringify({ folderId: 'folder-1', folderOwned: false }),
    });
  });

  it('validates source context through org-scoped reads and rejects unavailable sources', async () => {
    const { service, designService, lifecycle } = makeService();
    designService.getDesign.mockResolvedValue({ id: 'source-1', name: 'Catalog', doc: makeDoc() });

    await service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], sourceDesignId: 'source-1',
    });

    expect(designService.getDesign).toHaveBeenCalledWith('org-1', 'source-1');
    expect(designService.createBatch).toHaveBeenCalledWith('org-1', 'user-1', expect.objectContaining({
      sourceDesignId: 'source-1', sourceName: 'Catalog',
    }));

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], sourceTemplateId: 'foreign-template',
    })).rejects.toThrow('source is unavailable');
    expect(designService.getTemplate).toHaveBeenCalledWith('org-1', 'foreign-template');
    expect(lifecycle.createPendingJob).toHaveBeenCalledTimes(1);
  });

  it('rejects ambiguous and video source context before creating a job', async () => {
    const { service, designService, lifecycle } = makeService();

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }],
      sourceDesignId: 'source-1', sourceTemplateId: 'template-1',
    })).rejects.toThrow('one source design or template');
    expect(designService.getDesign).not.toHaveBeenCalled();
    expect(designService.getTemplate).not.toHaveBeenCalled();

    designService.getDesign.mockResolvedValue({
      id: 'source-1', name: 'Video source', doc: { ...makeDoc(), mode: 'video' },
    });
    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], sourceDesignId: 'source-1',
    })).rejects.toThrow('static image designs only');
    expect(designService.getDesign).toHaveBeenCalledWith('org-1', 'source-1');
    expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
  });

  it('rejects video documents, empty batches and non-string cell values', async () => {
    const { service } = makeService();
    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: { ...makeDoc(), mode: 'video' }, rows: [{}],
    })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.enqueueBulkCreate('org-1', 'user-1', { doc: makeDoc(), rows: [] }))
      .rejects.toThrow(/at least one/);
    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 42 } as any],
    })).rejects.toThrow(/strings/);
  });

  it('rejects an invalid transformed row before creating any job, folder, payload or event', async () => {
    const { service, lifecycle, fileService } = makeService();

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada', image: '=IMAGE("not a URL")' }],
    })).rejects.toThrow(/Row 1: outputs\.0\.pages\.0\.children\.0\.src.*image column "image", element "image-1"/);

    expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
    expect(fileService.createFolder).not.toHaveBeenCalled();
    expect(inngest.send).not.toHaveBeenCalled();
    expect(redis.size).toBe(0);
  });

  it('names the symbol image column and element instead of walking outputs', async () => {
    const { service } = makeService();
    const doc = makeDoc();
    doc.symbols = [{
      id: 'symbol-1', name: 'Footer', width: 100, height: 100,
      children: [{
        id: 'symbol-image', type: 'image', src: '/uploads/original.png', slot: { name: 'symbolImage', kind: 'image' },
        x: 0, y: 20, width: 50, height: 50, rotation: 0, opacity: 1, locked: false, hidden: false,
      }],
    }];

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc,
      rows: [{ symbolImage: 'not a URL' }],
    })).rejects.toThrow('image column "symbolImage", element "symbol-image"');
  });

  it('rejects row 3 remote image failures before every job, folder, event or output side effect', async () => {
    const {
      service, lifecycle, fileService, designService, renderService, storageService, aiMediaService, writes,
    } = makeService();
    const doc = makeDoc();
    doc.outputs[0].pages[0].children[0].slot.name = 'product_image';
    const rows = Array.from({ length: 5 }, (_, index) => ({
      name: `Product ${index + 1}`,
      product_image: `https://cdn.example.test/product-${index + 1}.png`,
    }));
    let active = 0;
    let maxActive = 0;
    mockSafeFetch.mockImplementation(async (url: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      try {
        if (url.endsWith('/product-3.png')) throw new Error('Blocked URL');
        return new Response(PNG_BYTES);
      } finally {
        active--;
      }
    });

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc, rows, nameBase: 'Launch',
    })).rejects.toThrow(
      'Row 3: rows[2].product_image (outputs.0.pages.0.children.0.src): Blocked URL'
    );

    expect(maxActive).toBe(1);
    expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
    expect(fileService.createFolder).not.toHaveBeenCalled();
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
    expect(designService.createDesign).not.toHaveBeenCalled();
    expect(renderService.renderPage).not.toHaveBeenCalled();
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(aiMediaService.saveUrlToFile).not.toHaveBeenCalled();
    expect(inngest.send).not.toHaveBeenCalled();
    expect(redis.size).toBe(0);
    expect(writes).toHaveLength(0);
  });

  it('rejects HTML returned for a remote row image before enqueue', async () => {
    const { service, lifecycle, fileService } = makeService();
    mockSafeFetch.mockImplementation(async (url: string) =>
      new Response(url.endsWith('/bad.png') ? '<html>Not an image</html>' : PNG_BYTES)
    );

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(),
      rows: [{ name: 'Ada', image: 'https://cdn.example.test/bad.png' }],
    })).rejects.toThrow(
      'Row 1: rows[0].image (outputs.0.pages.0.children.0.src): The image response did not contain a supported PNG, JPEG, or WebP image.'
    );

    expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
    expect(fileService.createFolder).not.toHaveBeenCalled();
    expect(inngest.send).not.toHaveBeenCalled();
    expect(redis.size).toBe(0);
  });

  it('rejects a declared oversize image before reading its body or creating side effects', async () => {
    const { service, lifecycle, fileService } = makeService();
    const response = new Response(PNG_BYTES, {
      headers: { 'content-length': String(IMAGE_SOURCE_MAX_BYTES + 1) },
    });
    const cancel = vi.spyOn(response.body!, 'cancel');
    const arrayBuffer = vi.spyOn(response, 'arrayBuffer');
    mockSafeFetch.mockImplementation(async (url: string) =>
      url.endsWith('/too-large.png') ? response : new Response(PNG_BYTES)
    );

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(),
      rows: [{ name: 'Ada', image: 'https://cdn.example.test/too-large.png' }],
    })).rejects.toThrow(/Row 1: rows\[0\]\.image .*20 MB/);

    expect(cancel).toHaveBeenCalledOnce();
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
    expect(fileService.createFolder).not.toHaveBeenCalled();
    expect(inngest.send).not.toHaveBeenCalled();
    expect(redis.size).toBe(0);
  });

  it('cancels an unknown-length image stream at the byte cap without enqueue side effects', async () => {
    const { service, lifecycle, fileService } = makeService();
    const cancel = vi.fn();
    let pulls = 0;
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls === 1) controller.enqueue(PNG_BYTES);
        else if (pulls === 2) controller.enqueue(Buffer.alloc(IMAGE_SOURCE_MAX_BYTES));
      },
      cancel,
    }));
    const arrayBuffer = vi.spyOn(response, 'arrayBuffer');
    mockSafeFetch.mockImplementation(async (url: string) =>
      url.endsWith('/chunked.png') ? response : new Response(PNG_BYTES)
    );

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(),
      rows: [{ name: 'Ada', image: 'https://cdn.example.test/chunked.png' }],
    })).rejects.toThrow(/Row 1: rows\[0\]\.image .*20 MB/);

    expect(cancel).toHaveBeenCalledOnce();
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
    expect(fileService.createFolder).not.toHaveBeenCalled();
    expect(inngest.send).not.toHaveBeenCalled();
    expect(redis.size).toBe(0);
  });

  it('retains only bounded source metadata while transforming 200 rows', async () => {
    const { service } = makeService();
    const preflight = vi.spyOn(service as any, '_preflightRemoteImages');
    const rows = Array.from({ length: 200 }, (_, index) => ({
      name: `Product ${index + 1} ${'x'.repeat(9900)}`,
      image: `https://cdn.example.test/product-${index + 1}.png`,
    }));

    await service.enqueueBulkCreate('org-1', 'user-1', { doc: makeDoc(), rows });

    expect(preflight).toHaveBeenCalledOnce();
    const [sources] = preflight.mock.calls[0];
    expect(Array.isArray(sources)).toBe(true);
    expect(sources).toHaveLength(200);
    expect(JSON.stringify(sources).length).toBeLessThan(100000);
    expect(sources[0]).toEqual({
      row: 1,
      url: 'https://cdn.example.test/product-1.png',
      documentPath: 'outputs.0.pages.0.children.0.src',
      column: 'image',
    });
  });

  it('does not raster-preflight an unchanged remote SVG template icon', async () => {
    const { service } = makeService();
    const doc = makeDoc();
    doc.outputs[0].children.push({
      id: 'icon-1', type: 'icon', src: 'https://api.iconify.design/mdi/rocket.svg', fill: '#000000',
      x: 20, y: 20, width: 20, height: 20,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    mockSafeFetch.mockImplementation(async (url: string) =>
      new Response(url.endsWith('.svg') ? '<svg xmlns="http://www.w3.org/2000/svg"></svg>' : PNG_BYTES)
    );

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc, rows: [{ name: 'Ada' }],
    })).resolves.toEqual({ id: 'job-1', status: 'pending', batchId: 'batch-1' });
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it('accepts spreadsheet image formulas and Drive links through the real validator', async () => {
    const { service } = makeService();
    const rows = [{
      name: 'Ada',
      image: '=IMAGE("https://drive.google.com/file/d/product-image-1/view?usp=sharing")',
    }];

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows, nameBase: 'Launch',
    })).resolves.toEqual({ id: 'job-1', status: 'pending', batchId: 'batch-1' });
  });

  it('rolls back batch metadata and its owned folder when starting the job fails', async () => {
    const { service, designService, fileService, aiSettings } = makeService();
    vi.mocked(inngest.send).mockRejectedValueOnce(new Error('Queue unavailable'));

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], nameBase: 'Launch',
    })).rejects.toThrow('Queue unavailable');

    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(fileService.deleteFolder).toHaveBeenCalledWith('org-1', 'batch-folder');
    expect(redis.has('design-bulk:payload:job-1')).toBe(false);
    // The request never started a runner, so the job row must not stay `pending`
    // for the sweep to re-dispatch into a misleading "payload expired" failure.
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1',
      'job-1',
      ['pending'],
      'failed',
      expect.objectContaining({ error: 'Queue unavailable' })
    );
  });

  it('still fails the job when the payload cleanup itself cannot reach Redis', async () => {
    const { service, aiSettings } = makeService();
    vi.mocked(inngest.send).mockRejectedValueOnce(new Error('Queue unavailable'));
    vi.mocked(ioRedis.del).mockRejectedValueOnce(new Error('Redis unavailable'));

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], nameBase: 'Launch',
    })).rejects.toThrow('Queue unavailable');

    // Payload cleanup is best-effort: a Redis outage must not leave the row
    // pending for the sweep to re-dispatch.
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1',
      'job-1',
      ['pending'],
      'failed',
      expect.objectContaining({ error: 'Queue unavailable' })
    );
  });

  it('returns only the matching operation and org, and tolerates malformed result state', async () => {
    const { service, aiSettings, designService } = makeService();
    expect(await service.getJob('org-1', 'job-1')).toMatchObject({
      id: 'job-1', batchId: 'batch-1', results: undefined,
    });
    expect(designService.getBatchByJobId).toHaveBeenCalledWith('org-1', 'job-1');
    expect(await service.getJob('other-org', 'job-1')).toBeNull();
    aiSettings.getMediaJobById.mockResolvedValueOnce({ id: 'other', organizationId: 'org-1', operation: 'other' });
    expect(await service.getJob('org-1', 'job-1')).toBeNull();
    aiSettings.getMediaJobById.mockResolvedValueOnce({
      id: 'job-1', organizationId: 'org-1', operation: DESIGN_BULK_CREATE_OPERATION, inputJson: '{bad',
    });
    await expect(service.getJob('org-1', 'job-1')).resolves.toMatchObject({ results: undefined });
    aiSettings.getMediaJobById.mockResolvedValueOnce({
      id: 'job-1', organizationId: 'org-1', operation: DESIGN_BULK_CREATE_OPERATION,
      inputJson: JSON.stringify({ folderId: 'batch-folder', folderOwned: true }),
    });
    await expect(service.getJob('org-1', 'job-1')).resolves.toMatchObject({ results: undefined });
    await expect(service.getJob('org-1', 'job-1')).resolves.not.toHaveProperty('inputJson');
    await expect(service.getJob('org-1', 'job-1')).resolves.not.toHaveProperty('userId');
  });
});

describe('DesignBulkCreateService processing', () => {
  it('creates editable designs, imports row images and writes self-contained archives and source files into the ZIP', async () => {
    const { service, designService, aiMediaService, fileService, aiSettings, writes, readFile, localAdapter, renderService } = makeService();
    seedPayload();

    await service.processBulkCreate('job-1');

    expect(designService.createDesign).toHaveBeenCalledTimes(2);
    for (const [, , data] of designService.createDesign.mock.calls) {
      expect(data.batchId).toBe('batch-1');
    }
    expect(designService.createDesign.mock.calls[0][2].doc.outputs[0].children[0].text).toBe('Hello Ada');
    expect(designService.createDesign.mock.calls[1][2].doc.outputs[0].children[0].text).toBe('Hello Grace');
    expect(aiMediaService.saveUrlToFile).toHaveBeenCalledTimes(2);
    expect(designService.createDesign.mock.calls[0][2].doc.outputs[0].pages[0].children[0]).toMatchObject({
      src: '/uploads/org/remote-a.png', fileId: 'remote-a', naturalWidth: 1, naturalHeight: 1,
      fitMode: 'cover',
    });
    expect(fileService.saveGeneratedMedia).toHaveBeenCalledTimes(9);
    expect(fileService.saveMediaInformation).toHaveBeenCalledTimes(2);
    expect(localAdapter.readFileStream).toHaveBeenCalledTimes(8);
    expect(localAdapter.writeFileStream).toHaveBeenCalledWith(expect.any(String), 'application/zip');
    const zipWrite = [...writes].reverse().find((write) => write.mime === 'application/zip')!;
    const entries = unzipSync(zipWrite.bytes);
    expect(Object.keys(entries)).toHaveLength(9);
    expect(Object.keys(entries)).toEqual(expect.arrayContaining([
      'results.json',
      'row-002-output-1-page-2.png',
      'editable/row-001.pdesign',
      'editable/row-002.pdesign',
      'source/template.pdesign',
      'source/data.csv',
    ]));
    const results = JSON.parse(strFromU8(entries['results.json']));
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ designId: 'design-Hello Ada', editableFileId: 'file-3' });
    expect(results[0].fileIds).toHaveLength(2);
    expect(results[1]).toMatchObject({ designId: 'design-Hello Grace', editableFileId: 'file-6' });

    for (const [index, remoteId] of ['remote-a', 'remote-b'].entries()) {
      const parsed = parsePostmillFile(entries[`editable/row-${String(index + 1).padStart(3, '0')}.pdesign`]);
      const doc = new DesignerDocService().validate(parsed.doc);
      expect(parsed.manifest.name).toBe(`Campaign ${index + 1}`);
      expect((doc.outputs[0] as any).children[0]).toMatchObject({
        type: 'text', text: `Hello ${index === 0 ? 'Ada' : 'Grace'}`,
      });
      expect(parsed.manifest.assets).toHaveProperty(remoteId);
      expect(parsed.manifest.assets).toHaveProperty('existing-file');
      expect(parsed.assets.get(parsed.manifest.assets![remoteId].path)).toBeDefined();
      const archiveEntries = unzipSync(entries[`editable/row-${String(index + 1).padStart(3, '0')}.pdesign`]);
      for (const previewName of ['previews/output-1-page-1.jpg', 'previews/output-1-page-2.jpg']) {
        const jpeg = Buffer.from(archiveEntries[previewName]);
        expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
        expect(await sharp(jpeg).metadata()).toMatchObject({ width: 1, height: 1, format: 'jpeg' });
      }
    }
    // Only the source template uses the bundle builder's render path. Rows
    // convert the four PNGs already rendered above instead of rendering again.
    expect(renderService.renderPage).toHaveBeenCalledTimes(4);
    expect(renderService.renderPageToFormat).toHaveBeenCalledTimes(2);
    const template = parsePostmillFile(entries['source/template.pdesign']);
    const templateDoc = new DesignerDocService().validate(template.doc);
    expect((templateDoc.outputs[0] as any).children[0].text).toBe('Hello {{name}}');
    expect(template.manifest.assets).toHaveProperty('existing-file');
    expect(strFromU8(entries['source/data.csv'])).toBe(
      '"name","image"\r\n"Ada","https://cdn.example.test/a.png"\r\n"Grace","https://cdn.example.test/b.png"'
    );
    expect(readFile.mock.calls.filter(([path]) => path === '/uploads/org/existing.png').length).toBe(1);
    // Shared template assets keep their File metadata in the batch bundle cache:
    // each new asset id is looked up once across all rows and the source bundle.
    expect(fileService.getFileRecordsByIds.mock.calls.map(([, ids]) => ids)).toEqual([
      ['existing-file', 'remote-a'],
      ['remote-b'],
    ]);
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1',
      'job-1',
      ['processing'],
      'completed',
      expect.objectContaining({ artifactUrl: '/uploads/org/artifact-9', error: null })
    );
    expect(redis.has('design-bulk:payload:job-1')).toBe(false);
  });

  it('writes outputs and the ZIP through the selected folder backend and stamps it (KAN-1171)', async () => {
    const { service, storageService, fileService, localAdapter } = makeService();
    storageService.resolveAdapterForFolderWithConfigId.mockResolvedValue({
      adapter: localAdapter,
      configId: 'r2-config',
    });
    seedPayload();

    await service.processBulkCreate('job-1');

    expect(storageService.resolveAdapterForFolderWithConfigId).toHaveBeenCalledWith(
      'batch-folder',
      'org-1',
      { forWrite: true },
    );
    const batchSaves = fileService.saveGeneratedMedia.mock.calls.filter(
      ([, data]) => data.folderId === 'batch-folder',
    );
    expect(batchSaves.length).toBeGreaterThan(0);
    for (const [, data] of batchSaves) {
      expect(data.storageProviderId).toBe('r2-config');
      expect(data.storageConfigId).toBe('r2-config');
    }
    // KAN-2292: the pre-write hosted-cap gate must also know the BYO
    // destination, otherwise an entitled BYO mount at the hosted cap is refused.
    const quotaCalls = storageService.assertWithinQuota.mock.calls;
    expect(quotaCalls.length).toBeGreaterThan(0);
    for (const [, , configId] of quotaCalls) {
      expect(configId).toBe('r2-config');
    }
    expect(batchSaves.some(([, data]) => data.name === 'Campaign.zip')).toBe(true);
  });

  it('notifies the initiator that a finished batch is ready in its folder', async () => {
    const { service, notificationService, aiSettings } = makeService();
    seedPayload();

    await service.processBulkCreate('job-1');

    expect(aiSettings.claimMediaJobStatus.mock.calls.some(([, , , to]) => to === 'completed')).toBe(true);
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(notificationService.notify).toHaveBeenCalledWith({
      orgId: 'org-1',
      category: 'media',
      title: 'Bulk Create finished',
      message: 'Bulk Create "Campaign" finished: 2 designs and the batch ZIP are ready in the batch folder in Files.',
      link: '/files/Campaign%20(job-1)',
      metadata: {
        mediaJobId: 'job-1',
        exportOutcome: 'completed',
        designCount: 2,
        batchId: 'batch-1',
        folderId: 'batch-folder',
        artifactUrl: '/uploads/org/artifact-9',
        zipFileId: 'file-9',
      },
      targetUserIds: ['user-1'],
      inAppTargetUserId: 'user-1',
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  });

  it('builds the canonical name path for a nested batch folder', async () => {
    const { service, notificationService, fileService } = makeService();
    fileService.getFolder.mockImplementation(async (_org: string, id: string) =>
      id === 'batch-folder'
        ? { id, name: 'Logos', parentId: 'brand' }
        : { id: 'brand', name: 'Brand assets', parentId: null }
    );
    seedPayload();

    await service.processBulkCreate('job-1');

    expect(notificationService.notify).toHaveBeenCalledWith(expect.objectContaining({
      link: '/files/Brand%20assets/Logos',
    }));
  });

  it('falls back to the Designer batch when the batch folder can no longer be resolved', async () => {
    const { service, notificationService, fileService } = makeService();
    fileService.getFolder.mockRejectedValue(new Error('folder gone'));
    seedPayload();

    await service.processBulkCreate('job-1');

    expect(notificationService.notify).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Bulk Create "Campaign" finished: 2 designs and the batch ZIP are ready in the Designer batch.',
      link: '/media/designer?batchId=batch-1',
    }));
  });

  it('falls back to the Designer batch when the finished batch has no folder', async () => {
    const { service, notificationService } = makeService();
    seedPayload();
    const payload = JSON.parse(redis.get('design-bulk:payload:job-1')!);
    delete payload.folderId;
    redis.set('design-bulk:payload:job-1', JSON.stringify(payload));

    await service.processBulkCreate('job-1');

    expect(notificationService.notify).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Bulk Create "Campaign" finished: 2 designs and the batch ZIP are ready in the Designer batch.',
      link: '/media/designer?batchId=batch-1',
    }));
  });

  it('does not fan a completion notice out to the org when the initiator is unknown', async () => {
    const { service, notificationService, job } = makeService();
    seedPayload();
    const payload = JSON.parse(redis.get('design-bulk:payload:job-1')!);
    delete payload.userId;
    redis.set('design-bulk:payload:job-1', JSON.stringify(payload));
    job.userId = null;

    await service.processBulkCreate('job-1');

    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('keeps auto-fit settings and authored boxes stable for long flat and rich values', async () => {
    const { service, designService, renderService } = makeService();
    const doc = makeDoc();
    Object.assign(doc.outputs[0].children[0], {
      fontSize: 40,
      autoFit: true,
      autoFitMinFontSize: 1,
    });
    doc.outputs[0].children.push({
      id: 'rich-text', type: 'text', text: '',
      richText: [{ text: 'For ' }, { text: '{{name}}', fontSize: 48, fontWeight: 700 }],
      x: 0, y: 20, width: 50, height: 20,
      rotation: 0, opacity: 1, locked: false, hidden: false,
      fontSize: 40, autoFit: true, autoFitMinFontSize: 2,
    });
    const value = 'socialmedia managers with an unbrokenSupercalifragilistic token';

    await service.enqueueBulkCreate('org-1', 'user-1', {
      doc,
      rows: [{ name: value, image: 'https://cdn.example.test/a.png' }],
      nameBase: 'Campaign',
    });
    await service.processBulkCreate('job-1');

    const saved = designService.createDesign.mock.calls[0][2].doc;
    expect(saved.outputs[0].children[0]).toMatchObject({
      text: `Hello ${value}`,
      x: 0, y: 0, width: 50, height: 20,
      fontSize: 40, autoFit: true, autoFitMinFontSize: 1,
    });
    expect(saved.outputs[0].children[2]).toMatchObject({
      x: 0, y: 20, width: 50, height: 20,
      fontSize: 40, autoFit: true, autoFitMinFontSize: 2,
      richText: [{ text: 'For ' }, { text: value, fontSize: 48, fontWeight: 700 }],
    });
    for (const call of renderService.renderPage.mock.calls) {
      expect(call[0].outputs[0].children[0]).toMatchObject({
        width: 50, height: 20, autoFit: true,
      });
      expect(call[0].outputs[0].children[2].richText[1].text).toBe(value);
    }
  });

  it('keeps independent solid and gradient colors on every editable row', async () => {
    const { service, designService } = makeService();
    const doc = makeDoc();
    doc.outputs[0].children.push({
      id: 'solid', type: 'shape', shape: 'rect', fill: '#000000', slot: { name: 'accent', kind: 'color' },
      x: 0, y: 20, width: 20, height: 20, rotation: 0, opacity: 1, locked: false, hidden: false,
    }, {
      id: 'gradient', type: 'shape', shape: 'rect', fill: '#000000',
      fillGradient: {
        type: 'linear',
        stops: [{ offset: 0, color: '{{gradientStart}}' }, { offset: 1, color: '{{gradientEnd}}' }],
      },
      x: 20, y: 20, width: 20, height: 20, rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    const rows = [
      { name: 'One', image: 'https://cdn.example.test/a.png', accent: '#110000', gradientStart: '#001100', gradientEnd: '#000011' },
      { name: 'Two', image: 'https://cdn.example.test/b.png', accent: '#220000', gradientStart: '#002200', gradientEnd: '#000022' },
      { name: 'Three', image: 'https://cdn.example.test/c.png', accent: '#330000', gradientStart: '#003300', gradientEnd: '#000033' },
    ];
    await service.enqueueBulkCreate('org-1', 'user-1', { doc, rows, nameBase: 'Campaign' });
    await service.processBulkCreate('job-1');

    expect(designService.createDesign).toHaveBeenCalledTimes(3);
    designService.createDesign.mock.calls.forEach(([, , data], index) => {
      expect(data.doc.outputs[0].children[0].text).toBe(`Hello ${rows[index].name}`);
      expect(data.doc.outputs[0].children[2]).toMatchObject({
        type: 'shape', fill: rows[index].accent, slot: { name: 'accent', kind: 'color' },
      });
      expect(data.doc.outputs[0].children[3].fillGradient.stops).toEqual([
        { offset: 0, color: rows[index].gradientStart },
        { offset: 1, color: rows[index].gradientEnd },
      ]);
    });
  });

  it('resolves an existing uploads replacement and bundles its real image bytes and dimensions', async () => {
    const { service, designService, fileService, readFile, aiMediaService, writes } = makeService();
    const localFile = {
      id: 'local-portrait', folderId: 'folder-assets', path: '/uploads/org/local-portrait.png',
      name: 'local-portrait.png', originalName: 'local-portrait.png', fileSize: PORTRAIT_BYTES.length,
    };
    fileService.getFileByPath.mockResolvedValue(localFile);
    fileService.getFileRecordsByIds.mockImplementation(async (_org: string, ids: string[]) =>
      ids.filter((id) => id === localFile.id).map(() => localFile)
    );
    readFile.mockResolvedValue(PORTRAIT_BYTES);
    seedPayload([{ name: 'Local', image: localFile.path }]);

    await service.processBulkCreate('job-1');

    expect(fileService.getFileByPath).toHaveBeenCalledWith('org-1', localFile.path);
    expect(aiMediaService.saveUrlToFile).not.toHaveBeenCalled();
    expect(designService.createDesign.mock.calls[0][2].doc.outputs[0].pages[0].children[0]).toMatchObject({
      src: localFile.path, fileId: localFile.id, naturalWidth: 2, naturalHeight: 4, fitMode: 'cover',
    });
    const zipWrite = [...writes].reverse().find((write) => write.mime === 'application/zip')!;
    const entries = unzipSync(zipWrite.bytes);
    const archive = parsePostmillFile(entries['editable/row-001.pdesign']);
    expect(archive.manifest.assets).toHaveProperty(localFile.id);
    expect(Buffer.from(archive.assets.get(`assets/${localFile.id}.png`)!)).toEqual(PORTRAIT_BYTES);
  });

  it('imports a preventSave uploads path once and reuses it across rows', async () => {
    const { service, designService, fileService, readFile } = makeService();
    const imported = {
      id: 'file-1', folderId: null, path: '/uploads/org/artifact-1',
      name: 'legacy.png', originalName: 'legacy.png', fileSize: PORTRAIT_BYTES.length,
    };
    fileService.getFileRecordsByIds.mockImplementation(async (_org: string, ids: string[]) =>
      ids.filter((id) => id === imported.id).map(() => imported)
    );
    readFile.mockResolvedValue(PORTRAIT_BYTES);
    seedPayload([
      { name: 'First', image: '/uploads/org/legacy.png' },
      { name: 'Second', image: '/uploads/org/legacy.png' },
    ]);

    await service.processBulkCreate('job-1');

    expect(fileService.getFileByPath).toHaveBeenCalledOnce();
    expect(readFile.mock.calls.filter(([path]) => path === '/uploads/org/legacy.png')).toHaveLength(1);
    for (const [, , data] of designService.createDesign.mock.calls) {
      expect(data.doc.outputs[0].pages[0].children[0]).toMatchObject({
        fileId: 'file-1', naturalWidth: 2, naturalHeight: 4, fitMode: 'cover',
      });
    }
    expect(fileService.deleteFile).not.toHaveBeenCalled();
  });

  it('uses real portrait and landscape metadata to cover-crop replacement pixels without distortion', async () => {
    const { service, designService } = makeService();
    const doc = makeDoc();
    Object.assign(doc.outputs[0].pages[0].children[0], {
      crop: { x: 0, y: 0, width: 10, height: 10 }, naturalWidth: 10, naturalHeight: 10,
    });
    redis.set('design-bulk:payload:job-1', JSON.stringify({
      organizationId: 'org-1', userId: 'user-1', nameBase: 'Campaign', folderId: 'batch-folder',
      folderOwned: true, doc,
      rows: [
        { name: 'Wide', image: 'https://cdn.example.test/landscape.png' },
        { name: 'Tall', image: 'https://cdn.example.test/portrait.png' },
      ],
    }));

    await service.processBulkCreate('job-1');

    const replacements = designService.createDesign.mock.calls.map(([, , data]) =>
      data.doc.outputs[0].pages[0].children[0]
    );
    expect(replacements).toMatchObject([
      { naturalWidth: 4, naturalHeight: 2, fitMode: 'cover' },
      { naturalWidth: 2, naturalHeight: 4, fitMode: 'cover' },
    ]);
    for (const element of replacements) {
      expect(element.crop).toBeUndefined();
      const draw = computeMediaDraw({
        sourceWidth: element.naturalWidth,
        sourceHeight: element.naturalHeight,
        targetWidth: element.width,
        targetHeight: element.height,
        fitMode: element.fitMode,
      });
      expect(draw.source.width / draw.source.height).toBeCloseTo(1);
      expect(draw.destination).toEqual({ x: 0, y: 0, width: 50, height: 50 });
    }
  });

  it('creates editable symbol variations and persists their row-owned images', async () => {
    const { service, designService } = makeService();
    const doc = makeDoc();
    doc.symbols = [{
      id: 'symbol-1', name: 'Footer', width: 100, height: 100,
      children: [{
        id: 'symbol-text', type: 'text', text: 'Old', slot: { name: 'headline', kind: 'text' },
        x: 0, y: 0, width: 50, height: 20, rotation: 0, opacity: 1, locked: false, hidden: false,
      }, {
        id: 'symbol-image', type: 'image', src: '{{symbolImage}}', slot: { name: 'symbolImage', kind: 'image' },
        x: 0, y: 20, width: 50, height: 50, rotation: 0, opacity: 1, locked: false, hidden: false,
      }, {
        id: 'symbol-shape', type: 'shape', shape: 'rect', fill: '#000000', slot: { name: 'accent', kind: 'color' },
        x: 0, y: 70, width: 50, height: 20, rotation: 0, opacity: 1, locked: false, hidden: false,
      }],
    }];
    redis.set('design-bulk:payload:job-1', JSON.stringify({
      organizationId: 'org-1', userId: 'user-1', nameBase: 'Campaign', doc,
      rows: [{
        name: 'Ada', image: 'https://cdn.example.test/page.png', headline: 'New footer',
        symbolImage: 'https://cdn.example.test/symbol.png', accent: '#ff0000',
      }],
    }));

    await service.processBulkCreate('job-1');

    expect(designService.createDesign.mock.calls[0][2].doc.symbols[0].children).toMatchObject([
      { text: 'New footer' },
      {
        src: '/uploads/org/remote-symbol.png', fileId: 'remote-symbol',
        naturalWidth: 1, naturalHeight: 1, fitMode: 'cover',
      },
      { fill: '#ff0000' },
    ]);
  });

  it('imports a repeated remote image only once for the whole batch', async () => {
    const { service, aiMediaService, designService } = makeService();
    seedPayload([
      { name: 'Ada', image: 'https://cdn.example.test/shared.png' },
      { name: 'Grace', image: 'https://cdn.example.test/shared.png' },
    ]);

    await service.processBulkCreate('job-1');

    expect(aiMediaService.saveUrlToFile).toHaveBeenCalledTimes(1);
    expect(designService.createDesign).toHaveBeenCalledTimes(2);
  });

  it('processes a five-row catalog with spreadsheet formulas through real document validation', async () => {
    const { service, designService, aiMediaService, renderService, aiSettings, writes } = makeService();
    seedPayload(Array.from({ length: 5 }, (_, index) => ({
      name: `Product ${index + 1}`,
      image: `=IMAGE("https://drive.google.com/file/d/product-${index + 1}/view?usp=sharing")`,
    })));

    await service.processBulkCreate('job-1');

    expect(designService.createDesign).toHaveBeenCalledTimes(5);
    expect(aiMediaService.saveUrlToFile).toHaveBeenCalledTimes(5);
    expect(aiMediaService.saveUrlToFile.mock.calls[0][1])
      .toBe('https://drive.google.com/uc?export=download&id=product-1');
    expect(renderService.renderPage).toHaveBeenCalledTimes(10);
    const completed = claimPatch(aiSettings, 'completed');
    expect(JSON.parse(completed!.inputJson)).toHaveLength(5);
    expect(JSON.parse(completed!.inputJson).every((result: any) => result.designId && !result.error)).toBe(true);
    expect(writes.some((write) => write.mime === 'application/zip')).toBe(true);
  });

  it('rolls back every created design and file when a remote image fails after preflight', async () => {
    const { service, designService, aiMediaService, aiSettings, fileService } = makeService();
    aiMediaService.saveUrlToFile
      .mockResolvedValueOnce({ id: 'remote-a', path: '/uploads/org/remote-a.png' })
      .mockRejectedValueOnce(new Error('Blocked URL'));
    seedPayload();

    await service.processBulkCreate('job-1');

    expect(designService.createDesign).toHaveBeenCalledTimes(1);
    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-Hello Ada');
    expect(aiMediaService.saveUrlToFile).toHaveBeenCalledTimes(2);
    for (const id of ['file-1', 'file-2', 'file-3', 'remote-a']) {
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', id);
    }
    expect(fileService.saveGeneratedMedia.mock.calls.some(([, data]) => data.name === 'Campaign.zip')).toBe(false);
    expect(fileService.deleteFolder).toHaveBeenCalledWith('org-1', 'batch-folder');
    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(aiSettings.claimMediaJobStatus.mock.calls.some(([, , , status]) => status === 'completed')).toBe(false);
    const failed = claimPatch(aiSettings, 'failed');
    expect(failed!.error).toBe('Row 2: Blocked URL');
    const results = JSON.parse(failed!.inputJson);
    expect(results).toHaveLength(2);
    expect(results.every((result: any) =>
      !result.designId && !result.editableFileId && result.fileIds.length === 0
    )).toBe(true);
    expect(results[1].error).toBe('Blocked URL');
  });

  it('allows an editable archive larger than the old 128 MB total cap', async () => {
    const { service, designExport, aiSettings } = makeService();
    const bytes = Buffer.alloc(128 * 1024 * 1024 + 1);
    vi.spyOn(designExport, 'buildBundleForDoc').mockResolvedValue({ bytes } as any);
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);

    await service.processBulkCreate('job-1');

    expect(aiSettings.claimMediaJobStatus.mock.calls.some(([, , , status]) => status === 'completed')).toBe(true);
  }, 20_000);

  it('enforces the batch cap before saving an oversized editable archive', async () => {
    const { service, designExport, aiSettings, fileService } = makeService();
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);
    vi.spyOn(designExport, 'buildBundleForDoc').mockResolvedValueOnce({
      bytes: { length: 1024 * 1024 * 1024 + 1 },
    } as any);

    await service.processBulkCreate('job-1');

    const failed = claimPatch(aiSettings, 'failed');
    expect(failed!.error).toBe('Row 1: Bulk Create output exceeds the 1 GB batch limit.');
    expect(fileService.saveGeneratedMedia).toHaveBeenCalledTimes(2);
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'file-1');
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'file-2');
  });

  it('escapes normalized source CSV cells for a rerun', async () => {
    const { service, writes } = makeService();
    seedPayload([{ name: 'Ada, "A"\nLine', image: 'https://cdn.example.test/a.png' }]);

    await service.processBulkCreate('job-1');

    const zipWrite = [...writes].reverse().find((write) => write.mime === 'application/zip')!;
    const entries = unzipSync(zipWrite.bytes);
    expect(strFromU8(entries['source/data.csv'])).toBe(
      '"name","image"\r\n"Ada, ""A""\nLine","https://cdn.example.test/a.png"'
    );
  });

  it('rolls back editable and source artifacts when final ZIP persistence fails', async () => {
    const { service, fileService, aiSettings } = makeService();
    let generated = 0;
    fileService.saveGeneratedMedia.mockImplementation(async (_org: string, data: any) => {
      if (data.name === 'Campaign.zip') throw new Error('ZIP write failed');
      return { id: `file-${++generated}`, ...data };
    });
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);

    await service.processBulkCreate('job-1');

    for (const id of ['file-1', 'file-2', 'file-3', 'file-4', 'file-5']) {
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', id);
    }
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1',
      'job-1',
      ['processing'],
      'failed',
      expect.objectContaining({ error: 'ZIP write failed' })
    );
    const failed = claimPatch(aiSettings, 'failed');
    expect(JSON.parse(failed!.inputJson)[0].editableFileId).toBeUndefined();
  });

  it('tracks an imported row image for rollback when metadata reading fails', async () => {
    const { service, fileService, localAdapter, aiSettings } = makeService();
    localAdapter.readFile.mockRejectedValueOnce(new Error('metadata read failed'));
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);

    await service.processBulkCreate('job-1');

    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'remote-a');
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1',
      'job-1',
      ['processing'],
      'failed',
      expect.objectContaining({ error: 'Row 1: metadata read failed' })
    );
  });

  it('keeps the editable archive when thumbnail metadata is unavailable', async () => {
    const { service, fileService, aiSettings } = makeService();
    fileService.saveMediaInformation.mockRejectedValue(new Error('thumbnail failed'));
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);

    await service.processBulkCreate('job-1');

    expect(aiSettings.claimMediaJobStatus.mock.calls.some(([, , , status]) => status === 'completed')).toBe(true);
    expect(fileService.deleteFile).not.toHaveBeenCalled();
  });

  it('cleans generated previews but preserves a caller-selected folder on rollback', async () => {
    const { service, designService, fileService } = makeService();
    designService.createDesign
      .mockResolvedValueOnce({ id: 'design-1', previewFileId: 'preview-1' })
      .mockRejectedValueOnce(new Error('render failed'));
    seedPayload();
    const payload = JSON.parse(redis.get('design-bulk:payload:job-1')!);
    payload.folderId = 'folder-1';
    payload.folderOwned = false;
    redis.set('design-bulk:payload:job-1', JSON.stringify(payload));

    await service.processBulkCreate('job-1');

    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-1');
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'preview-1');
    expect(fileService.deleteFolder).not.toHaveBeenCalled();
  });

  it('heartbeats the job row and leaves existing template image URLs untouched', async () => {
    const { service, aiSettings, designService } = makeService();
    seedPayload();

    await service.processBulkCreate('job-1');

    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1', 'job-1', ['pending'], 'processing'
    );
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1', 'job-1', ['processing'], 'processing'
    );
    expect(redis.has('design-bulk:progress:job-1')).toBe(true);
    expect(designService.createDesign.mock.calls[0][2].doc.outputs[0].children[1]).toMatchObject({
      src: 'https://cdn.example.test/existing.png', fileId: 'existing-file',
    });
  });

  it('stops when the sweep fails the job between a heartbeat read and its write', async () => {
    const { service, renderService, designService, fileService, localAdapter, job, armSweep, SWEEP_ERROR } = makeService();
    seedPayload();
    // The sweep declares the job dead while row 1 is rendering. On the pre-fix
    // code the heartbeat's read still saw `processing`, so its unconditional
    // write resurrected the job and the batch completed.
    renderService.renderPage.mockImplementationOnce(async () => {
      armSweep();
      return PNG_BYTES;
    });

    await service.processBulkCreate('job-1');

    expect(designService.createDesign).toHaveBeenCalledTimes(1);
    // The sweep owns the failed outcome and its rollback; the fenced runner must
    // stop before writing another artifact and must not overwrite/duplicate it.
    expect(designService.deleteDesign).not.toHaveBeenCalled();
    expect(fileService.deleteFile).not.toHaveBeenCalled();
    // `writeFileStream` is only used for the final batch ZIP.
    expect(localAdapter.writeFileStream).not.toHaveBeenCalled();
    expect(job.status).toBe('failed');
    expect(job.error).toBe(SWEEP_ERROR);
  });

  it('does not complete or keep artifacts when the sweep fails the job before the completion write', async () => {
    const { service, designService, fileService, notificationService, job, armSweep, SWEEP_ERROR } = makeService();
    let artifactId: string | undefined;
    const saveGeneratedMedia = fileService.saveGeneratedMedia.getMockImplementation()!;
    fileService.saveGeneratedMedia.mockImplementation(async (org: string, data: any) => {
      const created = await saveGeneratedMedia(org, data);
      // The ZIP artifact is persisted, then the sweep declares the job dead —
      // exactly the window the old completion read→unconditional write covered.
      if (data.name === 'Campaign.zip') {
        artifactId = created.id;
        armSweep();
      }
      return created;
    });
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);

    await service.processBulkCreate('job-1');

    // The post-write processing check sees the sweep's failed claim and discards
    // the just-written ZIP; the sweep owns the remaining rollback and notice.
    expect(artifactId).toBeDefined();
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', artifactId);
    expect(designService.deleteDesign).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(job.status).toBe('failed');
    expect(job.artifactUrl).toBeNull();
    expect(job.error).toBe(SWEEP_ERROR);
  });

  it('does not start a job the sweep already failed', async () => {
    const { service, aiSettings, designService, renderService } = makeService();
    seedPayload();
    aiSettings.getMediaJobByIdUnscoped.mockResolvedValueOnce({
      id: 'job-1', organizationId: 'org-1', operation: DESIGN_BULK_CREATE_OPERATION, status: 'failed',
    });

    await service.processBulkCreate('job-1');

    expect(designService.createDesign).not.toHaveBeenCalled();
    expect(renderService.renderPage).not.toHaveBeenCalled();
    expect(aiSettings.claimMediaJobStatus).not.toHaveBeenCalled();
  });

  it('does not start a job whose pending claim it loses', async () => {
    const { service, aiSettings, designService, renderService } = makeService();
    seedPayload();
    // Another path moved the row out of `pending` between our read and our claim.
    aiSettings.claimMediaJobStatus.mockResolvedValueOnce(0);

    await service.processBulkCreate('job-1');

    expect(designService.createDesign).not.toHaveBeenCalled();
    expect(renderService.renderPage).not.toHaveBeenCalled();
  });

  it('fails an all-failed batch without creating a ZIP', async () => {
    const { service, designService, aiSettings, writes } = makeService();
    designService.createDesign.mockRejectedValue(new Error('Invalid row'));
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);

    await service.processBulkCreate('job-1');

    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1',
      'job-1',
      ['processing'],
      'failed',
      expect.objectContaining({
        error: 'Row 1: Invalid row',
        inputJson: JSON.stringify([{ row: 1, fileIds: [], error: 'Invalid row' }]),
      })
    );
    expect(writes.some((write) => write.mime === 'application/zip')).toBe(false);
  });

  it('notifies the initiator when the batch fails', async () => {
    const { service, designService, notificationService } = makeService();
    designService.createDesign.mockRejectedValue(new Error('Invalid row'));
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);

    await service.processBulkCreate('job-1');

    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Bulk Create failed',
        message: expect.stringContaining('Invalid row'),
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true, comms: false },
        metadata: expect.objectContaining({ exportOutcome: 'failed' }),
      })
    );
  });

  it('never fails a completed batch when the notification throws', async () => {
    const { service, aiSettings, notificationService } = makeService();
    notificationService.notify.mockRejectedValueOnce(new Error('notifications offline'));
    seedPayload();

    await expect(service.processBulkCreate('job-1')).resolves.toBeUndefined();

    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1',
      'job-1',
      ['processing'],
      'completed',
      expect.objectContaining({ error: null })
    );
  });

  it('does not rerun a claimed or completed job', async () => {
    const { service, renderService } = makeService();
    seedPayload();
    redis.set('design-bulk:claim:job-1', '1');
    await service.processBulkCreate('job-1');
    expect(renderService.renderPage).not.toHaveBeenCalled();

    redis.clear();
    await service.processBulkCreate('job-1');
    expect(renderService.renderPage).not.toHaveBeenCalled();
  });

  it('marks an expired payload failed through the pending→failed claim and notifies the initiator', async () => {
    const { service, aiSettings, notificationService } = makeService();
    await service.processBulkCreate('job-1');
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1',
      'job-1',
      ['pending'],
      'failed',
      expect.objectContaining({ error: expect.stringMatching(/expired/) })
    );
    expect(await aiSettings.getMediaJobByIdUnscoped('job-1')).toMatchObject({
      status: 'failed', error: expect.stringMatching(/expired/),
    });
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Bulk Create failed',
        message: expect.stringContaining('payload expired'),
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true, comms: false },
        metadata: expect.objectContaining({ mediaJobId: 'job-1', exportOutcome: 'failed' }),
      })
    );
  });

  it('does not fail a job another path already finished when the payload expired', async () => {
    const { service, aiSettings, notificationService } = makeService();
    // The row moved off `pending` after our read — a runner that read the payload
    // before the TTL expired completed it (or is still processing). The late
    // expiry claim must lose and preserve that outcome.
    aiSettings.claimMediaJobStatus.mockResolvedValueOnce(0);

    await service.processBulkCreate('job-1');

    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1', 'job-1', ['pending'], 'failed',
      { error: expect.stringMatching(/expired/) }
    );
    // No unconditional write or failure notice may overwrite the recorded outcome.
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('does not start a job another path already moved out of pending', async () => {
    const { service, aiSettings, renderService } = makeService();
    seedPayload();
    // A live runner, the sweep, or an export path already claimed the row after our
    // status read. Losing the start claim must not rewrite `processing` over it.
    aiSettings.claimMediaJobStatus.mockResolvedValueOnce(0);

    await service.processBulkCreate('job-1');

    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1', 'job-1', ['pending'], 'processing'
    );
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    expect(renderService.renderPage).not.toHaveBeenCalled();
  });
});

// KAN-1701: the File-row save runs the hosted-quota gate after the bytes are
// already in tenant storage. A refusal must remove the just-written object
// instead of leaving an unmetered artifact with no Files row.
describe('DesignBulkCreateService artifact cleanup (KAN-1701)', () => {
  const quotaRefusal = () =>
    new Error('Hosted storage limit reached. Buy a storage add-on or upgrade your plan.');

  it('refuses a row buffer before writing when the hosted quota is exhausted', async () => {
    const { service, storageService, localAdapter, fileService } = makeService();
    storageService.assertWithinQuota.mockRejectedValue(quotaRefusal());

    await expect(
      (service as any)._saveBuffer('org-1', {
        name: 'row.png',
        bytes: PNG_BYTES,
        folderId: 'batch-folder',
        jobId: 'job-1',
      }),
    ).rejects.toThrow('Hosted storage limit reached.');

    // No paid bytes land in the bucket at all (root/platform folder => null config).
    expect(storageService.assertWithinQuota).toHaveBeenCalledWith('org-1', PNG_BYTES.length, null);
    expect(localAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(localAdapter.removeFile).not.toHaveBeenCalled();
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
  });

  it('removes the just-written persisted local image when its save is refused', async () => {
    const { service, aiSettings, localAdapter, fileService } = makeService();
    fileService.saveGeneratedMedia.mockRejectedValueOnce(quotaRefusal());
    seedPayload([{ name: 'Only', image: '/uploads/org/uploaded.png' }]);

    await service.processBulkCreate('job-1');

    // The first save is the row image persisted from /uploads/, before any
    // render or archive is produced; its object is discarded on refusal.
    expect(fileService.saveGeneratedMedia.mock.calls[0][1].name).toBe('uploaded.png');
    expect(localAdapter.removeFile).toHaveBeenCalledWith('/uploads/org/artifact-1');
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1',
      'job-1',
      ['processing'],
      'failed',
      expect.objectContaining({ error: expect.stringContaining('storage limit') })
    );
  });

  it('removes the just-written row image when the save is refused', async () => {
    const { service, fileService, localAdapter } = makeService();
    fileService.saveGeneratedMedia.mockRejectedValue(quotaRefusal());

    await expect(
      (service as any)._saveBuffer('org-1', {
        name: 'row.png',
        bytes: PNG_BYTES,
        folderId: 'batch-folder',
        jobId: 'job-1',
      }),
    ).rejects.toThrow('Hosted storage limit reached.');

    expect(localAdapter.writeBuffer).toHaveBeenCalled();
    expect(localAdapter.removeFile).toHaveBeenCalledWith('/uploads/org/artifact-1');
  });

  it('removes the just-written document when the save is refused', async () => {
    const { service, fileService, localAdapter } = makeService();
    fileService.saveGeneratedMedia.mockRejectedValue(quotaRefusal());

    await expect(
      (service as any)._saveDocument('org-1', {
        name: 'Campaign source data.csv',
        bytes: Buffer.from('a,b\n1,2'),
        folderId: 'batch-folder',
        jobId: 'job-1',
      }),
    ).rejects.toThrow('Hosted storage limit reached.');

    expect(localAdapter.removeFile).toHaveBeenCalledWith('/uploads/org/artifact-1');
  });

  it('removes the final batch zip when its save is refused', async () => {
    const { service, aiSettings, fileService, localAdapter } = makeService();
    seedPayload();
    const save = fileService.saveGeneratedMedia.getMockImplementation()!;
    fileService.saveGeneratedMedia.mockImplementation(async (org: string, data: any) => {
      if (data.name === 'Campaign.zip') throw quotaRefusal();
      return save(org, data);
    });

    await service.processBulkCreate('job-1');

    // The artifact write is the ZIP stream write; its save refusal cleans up.
    const artifactWrite = localAdapter.writeBuffer.mock.calls.at(-1)!;
    expect(artifactWrite[1]).toBe('application/zip');
    const writtenPaths = await Promise.all(
      localAdapter.writeBuffer.mock.results.map((result) => result.value),
    );
    expect(localAdapter.removeFile).toHaveBeenCalledWith(writtenPaths.at(-1));
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1',
      'job-1',
      ['processing'],
      'failed',
      expect.objectContaining({ error: expect.stringContaining('Hosted storage limit') })
    );
  });
});

describe('DesignBulkCreateService stuck-job recovery (KAN-2172)', () => {
  const error = 'Export exceeded its wall-clock budget with no live runner';

  it('claims, rolls back partial artifacts, and notifies the initiator after the runner dies', async () => {
    const { service, aiSettings, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    seedPayload();
    designService.getBatch.mockResolvedValue({
      id: 'batch-1', name: 'Launch', designs: [{ id: 'design-1' }, { id: 'design-2' }] as any[],
    });
    designService.getDesign
      .mockResolvedValueOnce({ id: 'design-1', previewFileId: 'preview-1' } as any)
      .mockResolvedValueOnce({ id: 'design-2', previewFileId: 'preview-2' } as any);
    fileService.getFilesByJobId.mockResolvedValue([{ id: 'file-1' }, { id: 'file-2' }]);

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1' },
      error,
    )).resolves.toBe(true);

    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1', 'job-1', ['processing'], 'failed', { error },
    );
    expect(job.error).toBe(error);
    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-1');
    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-2');
    for (const id of ['preview-1', 'preview-2', 'file-1', 'file-2']) {
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', id);
    }
    expect(fileService.deleteFolder).toHaveBeenCalledWith('org-1', 'batch-folder');
    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(notificationService.notify).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'org-1',
      category: 'media',
      title: 'Bulk Create failed',
      message: expect.stringContaining(error),
      targetUserIds: ['user-1'],
      metadata: expect.objectContaining({ mediaJobId: 'job-1', exportOutcome: 'failed' }),
    }));
  });

  it('does not touch a job or notify when the processing claim is lost', async () => {
    const { service, aiSettings, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    seedPayload();
    aiSettings.claimMediaJobStatus.mockResolvedValueOnce(0);

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1' },
      'swept',
    )).resolves.toBe(false);

    expect(job.status).toBe('processing');
    expect(designService.getBatchByJobId).not.toHaveBeenCalled();
    expect(designService.deleteDesign).not.toHaveBeenCalled();
    expect(fileService.deleteFile).not.toHaveBeenCalled();
    expect(fileService.deleteFolder).not.toHaveBeenCalled();
    expect(designService.deleteBatch).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('falls back to the persisted batch and job files when the Redis payload is gone', async () => {
    const { service, aiSettings, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    designService.getBatch.mockResolvedValue({
      id: 'batch-1', name: 'Launch', designs: [{ id: 'design-1' }] as any[],
    });
    designService.getDesign.mockResolvedValueOnce({ id: 'design-1', previewFileId: 'preview-1' } as any);
    fileService.getFilesByJobId.mockResolvedValue([{ id: 'file-1' }]);

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1', folderId: 'batch-folder' },
      'swept with a lost payload',
    )).resolves.toBe(true);

    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1', 'job-1', ['processing'], 'failed', { error: 'swept with a lost payload' },
    );
    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-1');
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'preview-1');
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'file-1');
    expect(fileService.deleteFolder).toHaveBeenCalledWith('org-1', 'batch-folder');
    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(notificationService.notify).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Bulk Create failed',
      message: expect.stringContaining('swept with a lost payload'),
      targetUserIds: ['user-1'],
    }));
  });

  it('keeps a caller-selected folder when the Redis payload is gone (no persisted folder ownership)', async () => {
    const { service, designService, fileService, job } = makeService();
    job.status = 'processing';
    designService.getBatch.mockResolvedValue({ id: 'batch-1', name: 'Launch', designs: [] as any[] });

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1', folderId: null },
      'swept with a lost payload',
    )).resolves.toBe(true);

    expect(fileService.deleteFolder).not.toHaveBeenCalled();
  });

  it('keeps the recorded failure when notification delivery fails', async () => {
    const { service, notificationService, job } = makeService();
    job.status = 'processing';
    seedPayload();
    notificationService.notify.mockRejectedValueOnce(new Error('notification down'));

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1' },
      error,
    )).resolves.toBe(true);

    expect(job.error).toBe(error);
  });

  it('does not fan a failure out to the whole org when no initiator is known', async () => {
    const { service, notificationService, job } = makeService();
    job.status = 'processing';

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1' },
      error,
    )).resolves.toBe(true);

    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('does not overwrite a sweep failure claimed before completion or send a completed notice', async () => {
    const { service, aiSettings, designService, fileService, notificationService, job } = makeService();
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);
    const save = fileService.saveGeneratedMedia.getMockImplementation()!;
    let artifactId: string | undefined;
    fileService.saveGeneratedMedia.mockImplementation(async (org: string, data: any) => {
      const created = await save(org, data);
      if (data.name === 'Campaign.zip') {
        artifactId = created.id;
        job.status = 'failed';
        job.error = 'Export exceeded its wall-clock budget with no live runner';
      }
      return created;
    });

    await service.processBulkCreate('job-1');

    expect(job.status).toBe('failed');
    expect(job.error).toBe('Export exceeded its wall-clock budget with no live runner');
    expect(aiSettings.claimMediaJobStatus.mock.calls.some(([, , , to]) => to === 'completed')).toBe(false);
    expect(artifactId).toBeDefined();
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', artifactId);
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(designService.deleteDesign).not.toHaveBeenCalled();
    expect(fileService.deleteFolder).not.toHaveBeenCalled();
  });

  it('skips the runner catch write, rollback, and failure notice when the sweep already owns failed', async () => {
    const { service, aiSettings, designService, notificationService, job } = makeService();
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);
    const claim = aiSettings.claimMediaJobStatus.getMockImplementation()!;
    aiSettings.claimMediaJobStatus.mockImplementation(async (
      org: string, id: string, from: string[], to: string, extra: Record<string, unknown> = {},
    ) => {
      if (to === 'failed') {
        job.status = 'failed';
        job.error = 'sweep failure';
        return 0;
      }
      return claim(org, id, from, to, extra);
    });
    designService.createDesign.mockRejectedValueOnce(new Error('row boom'));

    await service.processBulkCreate('job-1');

    expect(job.status).toBe('failed');
    expect(job.error).toBe('sweep failure');
    expect(designService.deleteDesign).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('stops before the next artifact write once the sweep claims failed mid-row', async () => {
    const { service, renderService, designService, fileService, localAdapter, notificationService, job } = makeService();
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);
    renderService.renderPage.mockImplementationOnce(async () => {
      job.status = 'failed';
      job.error = 'sweep owns failed';
      return PNG_BYTES;
    });

    await service.processBulkCreate('job-1');

    expect(job.status).toBe('failed');
    expect(job.error).toBe('sweep owns failed');
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
    expect(localAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(designService.deleteDesign).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('waits for the runner artifact lease before rolling back and emits one failure notice', async () => {
    const { service, aiSettings, designService, fileService, notificationService, job } = makeService();
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);
    designService.getBatch.mockResolvedValue({
      id: 'batch-1', name: 'Launch', designs: [{ id: 'design-1' }] as any[],
    });

    const events: string[] = [];
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let enteredWrite!: () => void;
    const writeEntered = new Promise<void>((resolve) => { enteredWrite = resolve; });
    const save = fileService.saveGeneratedMedia.getMockImplementation()!;
    let gated = false;
    fileService.saveGeneratedMedia.mockImplementation(async (org: string, data: any) => {
      if (!gated && data.name.includes('row-001')) {
        gated = true;
        events.push('write-start');
        enteredWrite();
        await writeGate;
        const result = await save(org, data);
        events.push('write-end');
        return result;
      }
      return save(org, data);
    });
    designService.getBatchByJobId.mockImplementation(async () => {
      events.push('snapshot');
      return { id: 'batch-1', name: 'Launch' };
    });
    designService.deleteDesign.mockImplementation(async () => { events.push('delete-design'); });
    notificationService.notify.mockImplementation(async () => { events.push('notify'); });

    const processing = service.processBulkCreate('job-1');
    await writeEntered;
    const sweep = service.failStuckBulkCreate({
      id: 'job-1', organizationId: 'org-1', userId: 'user-1', folderId: 'batch-folder',
    }, 'sweep owns failed');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(['write-start']);

    releaseWrite();
    const [won] = await Promise.all([sweep, processing]);

    expect(won).toBe(true);
    expect(events.indexOf('snapshot')).toBeGreaterThan(events.indexOf('write-end'));
    expect(events.indexOf('delete-design')).toBeGreaterThan(events.indexOf('snapshot'));
    expect(events.filter((event) => event === 'notify')).toHaveLength(1);
    expect(job.status).toBe('failed');
    expect(job.error).toBe('sweep owns failed');
    expect(aiSettings.claimMediaJobStatus.mock.calls.some(([, , , to]) => to === 'completed')).toBe(false);
  });
});

describe('DesignBulkCreateService snapshot read failures (KAN-2496)', () => {
  const error = 'Export exceeded its wall-clock budget with no live runner';
  const queuedCleanup = () => [...(redisSets.get('design-bulk:sweep-cleanup') ?? [])];
  const seedBatchRedisState = () => {
    seedPayload();
    redis.set('design-bulk:claim:job-1', 'claim-token');
    redis.set('design-bulk:progress:job-1', JSON.stringify({ done: 1, total: 2 }));
  };
  const expectBatchRedisStateKept = () => {
    expect(redis.get('design-bulk:payload:job-1')).toBeDefined();
    expect(redis.get('design-bulk:claim:job-1')).toBe('claim-token');
    expect(redis.get('design-bulk:progress:job-1')).toBeDefined();
  };
  const expectBatchRedisStateCleared = () => {
    expect(redis.get('design-bulk:payload:job-1')).toBeUndefined();
    expect(redis.get('design-bulk:claim:job-1')).toBeUndefined();
    expect(redis.get('design-bulk:progress:job-1')).toBeUndefined();
  };

  it('keeps the batch, Redis state, and cleanup marker when the batch lookup rejects', async () => {
    const { service, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    seedBatchRedisState();
    const batchLookup = designService.getBatchByJobId.getMockImplementation()!;
    designService.getBatchByJobId.mockRejectedValue(new Error('batch read failed'));

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1' },
      error,
    )).resolves.toBe(true);

    noSnapshotRollback(designService, fileService, notificationService);
    expectBatchRedisStateKept();
    expect(queuedCleanup()).toHaveLength(1);

    // A later sweep still cannot read the snapshot, so the marker must stay.
    await expect(service.resumeStuckBulkCreateCleanups()).resolves.toBe(0);
    expect(queuedCleanup()).toHaveLength(1);
    expect(designService.deleteBatch).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();

    designService.getBatchByJobId.mockImplementation(batchLookup);
    await expect(service.resumeStuckBulkCreateCleanups()).resolves.toBe(1);
    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-1');
    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(fileService.deleteFolder).toHaveBeenCalledWith('org-1', 'batch-folder');
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(queuedCleanup()).toHaveLength(0);
    expectBatchRedisStateCleared();
  });

  it('keeps the batch, Redis state, and cleanup marker when the batch detail read rejects', async () => {
    const { service, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    seedBatchRedisState();
    designService.getBatch.mockRejectedValueOnce(new Error('batch detail read failed'));

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1' },
      error,
    )).resolves.toBe(true);

    noSnapshotRollback(designService, fileService, notificationService);
    expectBatchRedisStateKept();
    expect(queuedCleanup()).toHaveLength(1);
  });

  it('keeps the batch, Redis state, and cleanup marker when a design snapshot read rejects', async () => {
    const { service, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    seedBatchRedisState();
    designService.getBatch.mockResolvedValue({
      id: 'batch-1', name: 'Launch', designs: [{ id: 'design-1' }, { id: 'design-2' }] as any[],
    });
    let failDesignRead = true;
    designService.getDesign.mockImplementation(async (_org: string, id: string) => {
      if (id === 'design-1') return { id, previewFileId: 'preview-1' };
      if (failDesignRead) {
        failDesignRead = false;
        throw new Error('design read failed');
      }
      return null;
    });

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1' },
      error,
    )).resolves.toBe(true);

    noSnapshotRollback(designService, fileService, notificationService);
    expectBatchRedisStateKept();
    expect(queuedCleanup()).toHaveLength(1);

    await expect(service.resumeStuckBulkCreateCleanups()).resolves.toBe(1);
    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-1');
    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-2');
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'preview-1');
    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(queuedCleanup()).toHaveLength(0);
    expectBatchRedisStateCleared();
  });

  it('keeps the batch, Redis state, and cleanup marker when the generated-files read rejects', async () => {
    const { service, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    seedBatchRedisState();
    designService.getDesign.mockResolvedValue({
      id: 'design-1', previewFileId: 'preview-1',
    } as any);
    fileService.getFilesByJobId.mockRejectedValueOnce(new Error('file query failed'));

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1' },
      error,
    )).resolves.toBe(true);

    noSnapshotRollback(designService, fileService, notificationService);
    expectBatchRedisStateKept();
    expect(queuedCleanup()).toHaveLength(1);

    await expect(service.resumeStuckBulkCreateCleanups()).resolves.toBe(1);
    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-1');
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'preview-1');
    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(queuedCleanup()).toHaveLength(0);
    expectBatchRedisStateCleared();
  });
});

describe('DesignBulkCreateService deletion failures (KAN-2580)', () => {
  const error = 'Export exceeded its wall-clock budget with no live runner';
  const queuedCleanup = () => [...(redisSets.get('design-bulk:sweep-cleanup') ?? [])];
  const seedBatchRedisState = () => {
    seedPayload();
    redis.set('design-bulk:claim:job-1', 'claim-token');
    redis.set('design-bulk:progress:job-1', JSON.stringify({ done: 1, total: 2 }));
  };
  const expectBatchRedisStateKept = () => {
    expect(redis.get('design-bulk:payload:job-1')).toBeDefined();
    expect(redis.get('design-bulk:claim:job-1')).toBe('claim-token');
    expect(redis.get('design-bulk:progress:job-1')).toBeDefined();
  };
  const expectBatchRedisStateCleared = () => {
    expect(redis.get('design-bulk:payload:job-1')).toBeUndefined();
    expect(redis.get('design-bulk:claim:job-1')).toBeUndefined();
    expect(redis.get('design-bulk:progress:job-1')).toBeUndefined();
  };
  const seedSnapshot = (
    designService: any,
    fileService: any,
  ) => {
    designService.getBatch.mockResolvedValue({
      id: 'batch-1', name: 'Launch', designs: [{ id: 'design-1' }] as any[],
    });
    designService.getDesign.mockResolvedValue({
      id: 'design-1', previewFileId: 'preview-1',
    } as any);
    fileService.getFilesByJobId.mockResolvedValue([{ id: 'file-1' }]);
  };

  it('keeps the batch, Redis state, and cleanup marker when design deletion rejects, then retries with one notice', async () => {
    const { service, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    seedBatchRedisState();
    seedSnapshot(designService, fileService);
    designService.deleteDesign.mockRejectedValueOnce(new Error('design delete failed'));

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1' },
      error,
    )).resolves.toBe(true);

    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'preview-1');
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'file-1');
    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-1');
    expect(fileService.deleteFolder).not.toHaveBeenCalled();
    expect(designService.deleteBatch).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
    expectBatchRedisStateKept();
    expect(queuedCleanup()).toHaveLength(1);

    await expect(service.resumeStuckBulkCreateCleanups()).resolves.toBe(1);

    expect(designService.deleteDesign).toHaveBeenCalledTimes(2);
    expect(fileService.deleteFolder).toHaveBeenCalledWith('org-1', 'batch-folder');
    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(queuedCleanup()).toHaveLength(0);
    expectBatchRedisStateCleared();
  });

  it('keeps a design and the batch metadata when its preview deletion rejects, then retries cleanly', async () => {
    const { service, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    seedBatchRedisState();
    seedSnapshot(designService, fileService);
    fileService.deleteFile.mockRejectedValueOnce(new Error('storage unavailable'));

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1' },
      error,
    )).resolves.toBe(true);

    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'preview-1');
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'file-1');
    // A soft-deleted design no longer appears in the next snapshot, so its
    // preview failure must not hide it from a later retry.
    expect(designService.deleteDesign).not.toHaveBeenCalled();
    expect(fileService.deleteFolder).not.toHaveBeenCalled();
    expect(designService.deleteBatch).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
    expectBatchRedisStateKept();
    expect(queuedCleanup()).toHaveLength(1);

    await expect(service.resumeStuckBulkCreateCleanups()).resolves.toBe(1);

    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-1');
    expect(fileService.deleteFolder).toHaveBeenCalledWith('org-1', 'batch-folder');
    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(queuedCleanup()).toHaveLength(0);
    expectBatchRedisStateCleared();
  });

  it('keeps the batch metadata and cleanup marker when batch deletion rejects, then retries with one notice', async () => {
    const { service, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    seedBatchRedisState();
    seedSnapshot(designService, fileService);
    designService.deleteBatch.mockRejectedValueOnce(new Error('batch metadata delete failed'));

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1' },
      error,
    )).resolves.toBe(true);

    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-1');
    expect(fileService.deleteFolder).toHaveBeenCalledWith('org-1', 'batch-folder');
    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(notificationService.notify).not.toHaveBeenCalled();
    expectBatchRedisStateKept();
    expect(queuedCleanup()).toHaveLength(1);

    await expect(service.resumeStuckBulkCreateCleanups()).resolves.toBe(1);

    expect(designService.deleteBatch).toHaveBeenCalledTimes(2);
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(queuedCleanup()).toHaveLength(0);
    expectBatchRedisStateCleared();
  });

  it('treats already-absent artifacts on retry as deleted and finishes with one notice', async () => {
    const { service, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    seedBatchRedisState();
    seedSnapshot(designService, fileService);
    designService.deleteBatch.mockRejectedValueOnce(new Error('batch metadata delete failed'));

    await expect(service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1' },
      error,
    )).resolves.toBe(true);
    expect(queuedCleanup()).toHaveLength(1);

    designService.deleteDesign.mockRejectedValue(
      Object.assign(new Error('Record to update not found'), { code: 'P2025' }),
    );
    fileService.deleteFile.mockRejectedValue(new HttpException('File not found', 404));
    fileService.deleteFolder.mockRejectedValue(new HttpException('Folder not found', 404));

    await expect(service.resumeStuckBulkCreateCleanups()).resolves.toBe(1);

    expect(designService.deleteBatch).toHaveBeenCalledTimes(2);
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(queuedCleanup()).toHaveLength(0);
    expectBatchRedisStateCleared();
  });
});

const noSnapshotRollback = (
  designService: { deleteDesign: any; deleteBatch: any },
  fileService: { deleteFile: any; deleteFolder: any },
  notificationService: { notify: any },
) => {
  expect(designService.deleteDesign).not.toHaveBeenCalled();
  expect(fileService.deleteFile).not.toHaveBeenCalled();
  expect(fileService.deleteFolder).not.toHaveBeenCalled();
  expect(designService.deleteBatch).not.toHaveBeenCalled();
  expect(notificationService.notify).not.toHaveBeenCalled();
};

describe('DesignBulkCreateService lease renewal (KAN-2362)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renews the owner-checked lease through a write lasting beyond the TTL so the sweep snapshot sees the artifact', async () => {
    vi.useFakeTimers();
    const { service, designService, fileService, notificationService, job } = makeService();
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);
    designService.getBatch.mockResolvedValue({
      id: 'batch-1', name: 'Launch', designs: [{ id: 'design-1' }] as any[],
    });
    const events: string[] = [];
    const savedIds: string[] = [];
    let zipId = '';
    let releaseZip!: () => void;
    const zipGate = new Promise<void>((resolve) => { releaseZip = resolve; });
    let enteredZip!: () => void;
    const zipEntered = new Promise<void>((resolve) => { enteredZip = resolve; });
    const save = fileService.saveGeneratedMedia.getMockImplementation()!;
    fileService.saveGeneratedMedia.mockImplementation(async (org: string, data: any) => {
      if (data.name === 'Campaign.zip') {
        events.push('zip-start');
        enteredZip();
        await zipGate;
      }
      const created = await save(org, data);
      savedIds.push(created.id);
      if (data.name === 'Campaign.zip') {
        zipId = created.id;
        events.push('zip-end');
      }
      return created;
    });
    fileService.getFilesByJobId.mockImplementation(async () =>
      savedIds.map((id) => ({ id }))
    );
    designService.getBatchByJobId.mockImplementation(async () => {
      events.push('snapshot');
      return { id: 'batch-1', name: 'Launch' };
    });
    designService.deleteDesign.mockImplementation(async () => { events.push('delete-design'); });

    const processing = service.processBulkCreate('job-1');
    await zipEntered;
    // The ZIP upload is still in flight past a full 30-second lease TTL.
    await vi.advanceTimersByTimeAsync(31_000);
    const sweep = service.failStuckBulkCreate({
      id: 'job-1', organizationId: 'org-1', userId: 'user-1', folderId: 'batch-folder',
    }, 'sweep owns failed');
    await vi.advanceTimersByTimeAsync(100);

    expect(job.status).toBe('failed');
    expect(events).not.toContain('snapshot');
    expect(fileService.deleteFile).not.toHaveBeenCalled();
    expect((ioRedis as any).eval.mock.calls.some(([script]: [string]) =>
      String(script).includes("'expire'")
    )).toBe(true);

    releaseZip();
    await vi.advanceTimersByTimeAsync(500);
    const [won] = await Promise.all([sweep, processing]);

    expect(won).toBe(true);
    expect(zipId).not.toBe('');
    expect(events.indexOf('snapshot')).toBeGreaterThan(events.indexOf('zip-end'));
    expect(events.indexOf('delete-design')).toBeGreaterThan(events.indexOf('snapshot'));
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', zipId);
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
  });

  it('stops renewing after a sweep failure so the bounded sweep settles while the ZIP write is still hung', async () => {
    vi.useFakeTimers();
    const { service, designService, fileService, notificationService, job } = makeService();
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);
    designService.getBatch.mockResolvedValue({
      id: 'batch-1', name: 'Launch', designs: [{ id: 'design-1' }] as any[],
    });
    const events: string[] = [];
    const savedIds: string[] = [];
    let zipId = '';
    let releaseZip!: () => void;
    const zipGate = new Promise<void>((resolve) => { releaseZip = resolve; });
    let enteredZip!: () => void;
    const zipEntered = new Promise<void>((resolve) => { enteredZip = resolve; });
    const save = fileService.saveGeneratedMedia.getMockImplementation()!;
    fileService.saveGeneratedMedia.mockImplementation(async (org: string, data: any) => {
      if (data.name === 'Campaign.zip') {
        events.push('zip-start');
        enteredZip();
        await zipGate;
      }
      const created = await save(org, data);
      savedIds.push(created.id);
      if (data.name === 'Campaign.zip') {
        zipId = created.id;
        events.push('zip-end');
      }
      return created;
    });
    fileService.getFilesByJobId.mockImplementation(async () =>
      savedIds.map((id) => ({ id }))
    );
    designService.getBatchByJobId.mockImplementation(async () => {
      events.push('snapshot');
      return { id: 'batch-1', name: 'Launch' };
    });
    designService.deleteDesign.mockImplementation(async () => { events.push('delete-design'); });
    notificationService.notify.mockImplementation(async () => { events.push('notify'); });

    const processing = service.processBulkCreate('job-1');
    await zipEntered;
    const sweep = service.failStuckBulkCreate({
      id: 'job-1', organizationId: 'org-1', userId: 'user-1', folderId: 'batch-folder',
    }, 'sweep owns failed');
    let sweepSettled = false;
    void sweep.then(() => { sweepSettled = true; }, () => { sweepSettled = true; });
    // The runner must stop renewing once the sweep owns `failed`; the lease
    // expires within the TTL so the bounded sweep settles even though the ZIP
    // write is still hung.
    await vi.advanceTimersByTimeAsync(36_000);

    expect(job.status).toBe('failed');
    expect(sweepSettled).toBe(true);
    await expect(sweep).resolves.toBe(true);
    expect(events).toContain('snapshot');
    expect(events).toContain('delete-design');
    expect(notificationService.notify).toHaveBeenCalledTimes(1);

    releaseZip();
    await vi.advanceTimersByTimeAsync(500);
    await processing;

    expect(zipId).not.toBe('');
    expect(events.indexOf('zip-end')).toBeGreaterThan(events.indexOf('snapshot'));
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', zipId);
    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-1');
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
  });

  it('discards a newly written ZIP when the lease is lost and the sweep already rolled back', async () => {
    vi.useFakeTimers();
    const { service, designService, fileService, notificationService, job } = makeService();
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);
    designService.getBatch.mockResolvedValue({
      id: 'batch-1', name: 'Launch', designs: [{ id: 'design-1' }] as any[],
    });
    const events: string[] = [];
    const savedIds: string[] = [];
    let zipId = '';
    let releaseZip!: () => void;
    const zipGate = new Promise<void>((resolve) => { releaseZip = resolve; });
    let enteredZip!: () => void;
    const zipEntered = new Promise<void>((resolve) => { enteredZip = resolve; });
    const save = fileService.saveGeneratedMedia.getMockImplementation()!;
    fileService.saveGeneratedMedia.mockImplementation(async (org: string, data: any) => {
      if (data.name === 'Campaign.zip') {
        events.push('zip-start');
        enteredZip();
        await zipGate;
      }
      const created = await save(org, data);
      savedIds.push(created.id);
      if (data.name === 'Campaign.zip') {
        zipId = created.id;
        events.push('zip-end');
      }
      return created;
    });
    fileService.getFilesByJobId.mockImplementation(async () =>
      savedIds.map((id) => ({ id }))
    );
    designService.getBatchByJobId.mockImplementation(async () => {
      events.push('snapshot');
      return { id: 'batch-1', name: 'Launch' };
    });
    // Simulate a stalled/failed renewal: the lease expires under the write.
    const originalEval = (ioRedis as any).eval.getMockImplementation()!;
    (ioRedis as any).eval.mockImplementation(async (...args: unknown[]) => {
      if (String(args[0]).includes("'expire'")) return 0;
      return originalEval(...args);
    });

    const processing = service.processBulkCreate('job-1');
    await zipEntered;
    await vi.advanceTimersByTimeAsync(31_000);
    const sweep = service.failStuckBulkCreate({
      id: 'job-1', organizationId: 'org-1', userId: 'user-1', folderId: 'batch-folder',
    }, 'sweep owns failed');
    await vi.advanceTimersByTimeAsync(100);
    const won = await sweep;

    expect(won).toBe(true);
    expect(job.status).toBe('failed');
    expect(events).toContain('snapshot');
    expect(events).not.toContain('zip-end');
    const sweepDeletes = fileService.deleteFile.mock.calls.length;

    releaseZip();
    await vi.advanceTimersByTimeAsync(100);
    await processing;

    expect(zipId).not.toBe('');
    expect(events.indexOf('snapshot')).toBeLessThan(events.indexOf('zip-end'));
    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', zipId);
    expect(fileService.deleteFile.mock.calls.length).toBe(sweepDeletes + 1);
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
  });

  it('queues cleanup for a later sweep when the lease stays held past the bounded wait', async () => {
    vi.useFakeTimers();
    const { service, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    seedPayload();
    designService.getBatch.mockResolvedValue({
      id: 'batch-1', name: 'Launch', designs: [{ id: 'design-1' }] as any[],
    });
    // Simulate a lease that never expires within the bounded sweep wait (e.g. a
    // different process that has not yet stopped renewing).
    redis.set('design-bulk:lease:job-1', 'other-owner');

    const sweep = service.failStuckBulkCreate(
      { id: 'job-1', organizationId: 'org-1', userId: 'user-1', folderId: 'batch-folder' },
      'sweep owns failed',
    );
    let settled = false;
    void sweep.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(36_000);

    expect(settled).toBe(true);
    await expect(sweep).resolves.toBe(true);
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(designService.deleteDesign).not.toHaveBeenCalled();
    const queued = [...redisSets.get('design-bulk:sweep-cleanup') ?? []];
    expect(queued).toHaveLength(1);
    expect(JSON.parse(queued[0])).toMatchObject({
      jobId: 'job-1', organizationId: 'org-1', error: 'sweep owns failed',
    });

    // Once the lease frees, a later sweep pass completes the rollback and sends
    // the single failure notice, then clears the queued marker.
    redis.delete('design-bulk:lease:job-1');
    await expect(service.resumeStuckBulkCreateCleanups()).resolves.toBe(1);

    expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'design-1');
    expect(fileService.deleteFolder).toHaveBeenCalledWith('org-1', 'batch-folder');
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(redisSets.get('design-bulk:sweep-cleanup')?.size ?? 0).toBe(0);
  });
});

describe('DesignBulkCreateService expired payload rollback (KAN-2091)', () => {
  it('removes the pre-created empty batch and its owned folder when the payload expired', async () => {
    const { service, aiSettings, designService, fileService } = makeService();
    await service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], nameBase: 'Launch',
    });
    // The 24 h payload is gone before any runner reads it.
    redis.delete('design-bulk:payload:job-1');

    await service.processBulkCreate('job-1');

    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(fileService.deleteFolder).toHaveBeenCalledWith('org-1', 'batch-folder');
    expect(await aiSettings.getMediaJobByIdUnscoped('job-1')).toMatchObject({
      status: 'failed', error: expect.stringMatching(/expired/),
    });
  });

  it('removes a stale batch but preserves a caller-selected folder when the payload expired', async () => {
    const { service, designService, fileService } = makeService();
    await service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], nameBase: 'Launch', folderId: 'folder-1',
    });
    redis.delete('design-bulk:payload:job-1');

    await service.processBulkCreate('job-1');

    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(fileService.deleteFolder).not.toHaveBeenCalled();
  });

  it('removes a stale batch when a pending job has no cleanup manifest', async () => {
    const { service, designService, fileService } = makeService();

    await service.processBulkCreate('job-1');

    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(fileService.deleteFolder).not.toHaveBeenCalled();
  });

  it('still fails the job and removes the batch when the expired folder cannot be removed', async () => {
    const { service, aiSettings, designService, fileService } = makeService();
    await service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], nameBase: 'Launch',
    });
    redis.delete('design-bulk:payload:job-1');
    fileService.deleteFolder.mockRejectedValueOnce(new Error('Folder is not empty'));

    await service.processBulkCreate('job-1');

    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(await aiSettings.getMediaJobByIdUnscoped('job-1')).toMatchObject({
      status: 'failed', error: expect.stringMatching(/expired/),
    });
  });

  it('leaves the batch intact when another path owns the payload-expiry transition', async () => {
    const { service, aiSettings, designService, fileService } = makeService();
    await service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], nameBase: 'Launch',
    });
    redis.delete('design-bulk:payload:job-1');
    aiSettings.claimMediaJobStatus.mockResolvedValueOnce(0);

    await service.processBulkCreate('job-1');

    expect(designService.deleteBatch).not.toHaveBeenCalled();
    expect(fileService.deleteFolder).not.toHaveBeenCalled();
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalledWith(
      'org-1', 'job-1', expect.objectContaining({ error: expect.stringMatching(/expired/) })
    );
  });
});
