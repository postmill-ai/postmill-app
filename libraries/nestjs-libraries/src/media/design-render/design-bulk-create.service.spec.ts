import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile as readDiskFile } from 'fs/promises';
import { Readable } from 'stream';
import { strFromU8, unzipSync } from 'fflate';
import sharp from 'sharp';

const redis = new Map<string, string>();
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    get: vi.fn(async (key: string) => redis.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && redis.has(key)) return null;
      redis.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (key: string) => {
      redis.delete(key);
      return 1;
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

import { BadRequestException } from '@nestjs/common';
import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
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
  const aiSettings = {
    getMediaJobById: vi.fn(async () => job.organizationId === 'org-1' ? job : null),
    getMediaJobByIdUnscoped: vi.fn(async () => ({ ...job })),
    updateMediaJob: vi.fn(async (_org: string, _id: string, update: any) => {
      Object.assign(job, update);
      return job;
    }),
    claimMediaJobStatus: vi.fn(async (
      _org: string,
      _id: string,
      from: string[],
      to: string,
      extra: Record<string, unknown> = {},
    ) => {
      if (!from.includes(job.status)) return 0;
      Object.assign(job, extra, { status: to });
      return 1;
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
    getBatch: vi.fn(async () => ({ id: 'batch-1', name: 'Launch', designs: [] as any[] })),
    deleteBatch: vi.fn(async () => undefined),
  };
  const designerDocService = new DesignerDocService();
  vi.spyOn(designerDocService, 'validate');
  const remoteFiles = new Map<string, any>();
  const existingFile = {
    id: 'existing-file', folderId: null, path: '/uploads/org/existing.png',
    name: 'existing.png', originalName: 'existing.png', fileSize: PNG_BYTES.length,
  };
  const fileService = {
    getFolder: vi.fn(async () => ({ id: 'folder-1' })),
    createFolder: vi.fn(async () => ({ id: 'batch-folder' })),
    deleteFolder: vi.fn(async () => undefined),
    deleteFile: vi.fn(async () => undefined),
    getFileById: vi.fn(async (_org: string, id: string) =>
      id === existingFile.id ? existingFile : remoteFiles.get(id) ?? null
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
  };
  const aiMediaService = {
    saveUrlToFile: vi.fn(async (
      _org: string,
      url: string,
      _prefix?: string,
      options?: { writeGuard?: <T>(write: () => Promise<T>) => Promise<T> },
    ) => {
      const persist = async () => {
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
      };
      return options?.writeGuard ? options.writeGuard(persist) : persist();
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
  );
  const notificationService = { notify: vi.fn(async (_options: any) => undefined) };
  const service = new DesignBulkCreateService(
    renderService as any, lifecycle as any, aiSettings as any, designService as any,
    designerDocService as any, fileService as any, storageService as any, aiMediaService as any,
    designExport, notificationService as any,
  );
  return {
    service, job, renderService, lifecycle, aiSettings, designService, designerDocService,
    fileService, storageService, aiMediaService, writes, localAdapter, readFile, designExport,
    notificationService,
  };
};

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
  vi.clearAllMocks();
  mockSafeFetch.mockReset();
  mockSafeFetch.mockImplementation(async () => new Response(PNG_BYTES));
});

describe('DesignBulkCreateService enqueue and status', () => {
  it('validates and enqueues an org-owned static batch', async () => {
    const { service, lifecycle, designerDocService, fileService, designService, aiSettings } = makeService();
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
      folderId: 'folder-1',
      folderOwned: false,
    });
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    expect(designService.createBatch).toHaveBeenCalledWith('org-1', 'user-1', {
      name: 'Launch', jobId: 'job-1', sourceDesignId: undefined,
      sourceTemplateId: undefined, sourceName: 'Launch',
    });
    expect(inngest.send).toHaveBeenCalledWith(expect.objectContaining({
      name: 'media/design-export', data: { jobId: 'job-1' },
    }));
  });

  it('creates a dedicated batch folder when none was selected and persists ownership on the job', async () => {
    const { service, fileService, aiSettings, job } = makeService();
    await service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], nameBase: 'Launch',
    });

    expect(fileService.createFolder).toHaveBeenCalledWith('org-1', { name: 'Launch (job-1)' });
    expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', { folderId: 'batch-folder' });
    expect(job.folderId).toBe('batch-folder');
    expect(JSON.parse(redis.get('design-bulk:payload:job-1')!)).toMatchObject({
      folderId: 'batch-folder', folderOwned: true,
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
    const { service, designService, fileService } = makeService();
    vi.mocked(inngest.send).mockRejectedValueOnce(new Error('Queue unavailable'));

    await expect(service.enqueueBulkCreate('org-1', 'user-1', {
      doc: makeDoc(), rows: [{ name: 'Ada' }], nameBase: 'Launch',
    })).rejects.toThrow('Queue unavailable');

    expect(designService.deleteBatch).toHaveBeenCalledWith('org-1', 'batch-1');
    expect(fileService.deleteFolder).toHaveBeenCalledWith('org-1', 'batch-folder');
    expect(redis.has('design-bulk:payload:job-1')).toBe(false);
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
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1',
      'job-1',
      ['processing'],
      'completed',
      expect.objectContaining({ artifactUrl: '/uploads/org/artifact-9' }),
    );
    expect(redis.has('design-bulk:payload:job-1')).toBe(false);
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
    fileService.getFileById.mockImplementation(async (_org: string, id: string) =>
      id === localFile.id ? localFile : null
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
    fileService.getFileById.mockImplementation(async (_org: string, id: string) =>
      id === imported.id ? imported : null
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
    const completed = aiSettings.claimMediaJobStatus.mock.calls.find(
      ([, , , to]) => to === 'completed',
    )?.[4];
    expect(JSON.parse(completed.inputJson)).toHaveLength(5);
    expect(JSON.parse(completed.inputJson).every((result: any) => result.designId && !result.error)).toBe(true);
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
    expect(aiSettings.claimMediaJobStatus.mock.calls.some(([, , , to]) => to === 'completed')).toBe(false);
    const failed = aiSettings.claimMediaJobStatus.mock.calls.find(([, , , to]) => to === 'failed')?.[4];
    expect(failed.error).toBe('Row 2: Blocked URL');
    const results = JSON.parse(failed.inputJson);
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

    expect(aiSettings.claimMediaJobStatus.mock.calls.some(([, , , to]) => to === 'completed')).toBe(true);
  }, 20_000);

  it('enforces the batch cap before saving an oversized editable archive', async () => {
    const { service, designExport, aiSettings, fileService } = makeService();
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);
    vi.spyOn(designExport, 'buildBundleForDoc').mockResolvedValueOnce({
      bytes: { length: 1024 * 1024 * 1024 + 1 },
    } as any);

    await service.processBulkCreate('job-1');

    const failed = aiSettings.claimMediaJobStatus.mock.calls.find(([, , , to]) => to === 'failed')?.[4];
    expect(failed.error).toBe('Row 1: Bulk Create output exceeds the 1 GB batch limit.');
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
    const failedClaim = [...aiSettings.claimMediaJobStatus.mock.calls].reverse().find(
      ([, , , to]) => to === 'failed',
    );
    expect(failedClaim?.[4]).toEqual(expect.objectContaining({ error: 'ZIP write failed' }));
    expect(JSON.parse(failedClaim?.[4].inputJson)[0].editableFileId).toBeUndefined();
  });

  it('tracks an imported row image for rollback when metadata reading fails', async () => {
    const { service, fileService, localAdapter, aiSettings, job } = makeService();
    localAdapter.readFile.mockRejectedValueOnce(new Error('metadata read failed'));
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);

    await service.processBulkCreate('job-1');

    expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'remote-a');
    expect(job.status).toBe('failed');
    expect(job.error).toBe('Row 1: metadata read failed');
  });

  it('keeps the editable archive when thumbnail metadata is unavailable', async () => {
    const { service, fileService, aiSettings } = makeService();
    fileService.saveMediaInformation.mockRejectedValue(new Error('thumbnail failed'));
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);

    await service.processBulkCreate('job-1');

    expect(aiSettings.claimMediaJobStatus.mock.calls.some(([, , , to]) => to === 'completed')).toBe(true);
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
      'org-1', 'job-1', ['processing'], 'processing',
    );
    expect(redis.has('design-bulk:progress:job-1')).toBe(true);
    expect(designService.createDesign.mock.calls[0][2].doc.outputs[0].children[1]).toMatchObject({
      src: 'https://cdn.example.test/existing.png', fileId: 'existing-file',
    });
  });

  it('stops on a terminal sweep status and never resurrects the job as completed', async () => {
    const { service, aiSettings, designService, fileService, notificationService, job } = makeService();
    seedPayload();
    designService.createDesign.mockImplementationOnce(async () => {
      job.status = 'failed';
      job.error = 'sweep owns failed';
      return { id: 'design-1', previewFileId: 'preview-1' };
    });

    await service.processBulkCreate('job-1');

    expect(designService.createDesign).toHaveBeenCalledTimes(1);
    expect(aiSettings.claimMediaJobStatus.mock.calls.some(([, , , to]) => to === 'completed')).toBe(false);
    expect(job.status).toBe('failed');
    expect(job.error).toBe('sweep owns failed');
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
    expect(designService.deleteDesign).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('fails an all-failed batch without creating a ZIP', async () => {
    const { service, designService, aiSettings, writes } = makeService();
    designService.createDesign.mockRejectedValue(new Error('Invalid row'));
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);

    await service.processBulkCreate('job-1');

    const failed = aiSettings.claimMediaJobStatus.mock.calls.find(([, , , to]) => to === 'failed')?.[4];
    expect(failed).toMatchObject({
      error: 'Row 1: Invalid row',
      inputJson: JSON.stringify([{ row: 1, fileIds: [], error: 'Invalid row' }]),
    });
    expect(writes.some((write) => write.mime === 'application/zip')).toBe(false);
  });

  it('notifies the initiator with the batch outcome even after the dialog poll stopped', async () => {
    const { service, notificationService } = makeService();
    seedPayload();

    await service.processBulkCreate('job-1');

    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        category: 'media',
        title: 'Bulk Create finished',
        message: expect.stringContaining('2 designs'),
        link: '/files',
        targetUserIds: ['user-1'],
        channels: { email: false, push: false, inApp: true },
        metadata: expect.objectContaining({ mediaJobId: 'job-1', exportOutcome: 'completed' }),
      })
    );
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
        metadata: expect.objectContaining({ exportOutcome: 'failed' }),
      })
    );
  });

  it('never fails a completed batch when the notification throws', async () => {
    const { service, aiSettings, notificationService } = makeService();
    notificationService.notify.mockRejectedValueOnce(new Error('notifications offline'));
    seedPayload();

    await expect(service.processBulkCreate('job-1')).resolves.toBeUndefined();

    expect(aiSettings.claimMediaJobStatus.mock.calls.some(([, , , to]) => to === 'completed')).toBe(true);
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

  it('marks an expired payload failed and notifies the initiator', async () => {
    const { service, aiSettings, notificationService } = makeService();
    await service.processBulkCreate('job-1');
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1', 'job-1', ['pending'], 'failed', { error: expect.stringMatching(/expired/) },
    );
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Bulk Create failed',
        message: expect.stringContaining('payload expired'),
        targetUserIds: ['user-1'],
        metadata: expect.objectContaining({ mediaJobId: 'job-1', exportOutcome: 'failed' }),
      })
    );
  });
});

describe('DesignBulkCreateService stuck-job recovery (KAN-2172)', () => {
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

    const won = await service.failStuckBulkCreate({
      id: 'job-1', organizationId: 'org-1', userId: 'user-1',
      operation: DESIGN_BULK_CREATE_OPERATION, status: 'processing',
    } as any, 'Export exceeded its wall-clock budget with no live runner');

    expect(won).toBe(true);
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1', 'job-1', ['processing'], 'failed',
      { error: 'Export exceeded its wall-clock budget with no live runner' },
    );
    expect(job.error).toBe('Export exceeded its wall-clock budget with no live runner');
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
      message: expect.stringContaining('Export exceeded its wall-clock budget with no live runner'),
      targetUserIds: ['user-1'],
      metadata: expect.objectContaining({ mediaJobId: 'job-1', exportOutcome: 'failed' }),
    }));
  });

  it('does not touch a job or notify when the processing claim is lost', async () => {
    const { service, aiSettings, designService, fileService, notificationService, job } = makeService();
    job.status = 'processing';
    seedPayload();
    aiSettings.claimMediaJobStatus.mockResolvedValueOnce(0);

    const won = await service.failStuckBulkCreate({
      id: 'job-1', organizationId: 'org-1', userId: 'user-1',
      operation: DESIGN_BULK_CREATE_OPERATION, status: 'processing',
    } as any, 'swept');

    expect(won).toBe(false);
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
    designService.getDesign.mockResolvedValueOnce({
      id: 'design-1', previewFileId: 'preview-1',
    } as any);
    fileService.getFilesByJobId.mockResolvedValue([{ id: 'file-1' }]);

    const won = await service.failStuckBulkCreate({
      id: 'job-1', organizationId: 'org-1', userId: 'user-1',
      folderId: 'batch-folder',
      operation: DESIGN_BULK_CREATE_OPERATION, status: 'processing',
    } as any, 'swept with a lost payload');

    expect(won).toBe(true);
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1', 'job-1', ['processing'], 'failed',
      { error: 'swept with a lost payload' },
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
    designService.getBatch.mockResolvedValue({
      id: 'batch-1', name: 'Launch', designs: [] as any[],
    });

    const won = await service.failStuckBulkCreate({
      id: 'job-1', organizationId: 'org-1', userId: 'user-1',
      folderId: null,
      operation: DESIGN_BULK_CREATE_OPERATION, status: 'processing',
    } as any, 'swept with a lost payload');

    expect(won).toBe(true);
    expect(fileService.deleteFolder).not.toHaveBeenCalled();
  });
  it('does not overwrite a sweep failure claimed before completion or send a completed notice', async () => {
    const { service, aiSettings, designService, fileService, notificationService, job } = makeService();
    seedPayload([{ name: 'Only', image: 'https://cdn.example.test/a.png' }]);
    const save = fileService.saveGeneratedMedia.getMockImplementation()!;
    fileService.saveGeneratedMedia.mockImplementation(async (org: string, data: any) => {
      const created = await save(org, data);
      if (data.name === 'Campaign.zip') {
        // Simulate the sweep's atomic processing -> failed claim landing just
        // before the runner attempts its completion transition.
        job.status = 'failed';
        job.error = 'Export exceeded its wall-clock budget with no live runner';
      }
      return created;
    });

    await service.processBulkCreate('job-1');

    expect(job.status).toBe('failed');
    expect(job.error).toBe('Export exceeded its wall-clock budget with no live runner');
    expect(aiSettings.claimMediaJobStatus.mock.calls.some(([, , , to]) => to === 'completed')).toBe(true);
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
    designService.deleteDesign.mockImplementation(async () => {
      events.push('delete-design');
    });
    notificationService.notify.mockImplementation(async () => {
      events.push('notify');
    });

    const processing = service.processBulkCreate('job-1');
    await writeEntered;
    const sweep = service.failStuckBulkCreate({
      id: 'job-1', organizationId: 'org-1', userId: 'user-1',
      folderId: 'batch-folder',
      operation: DESIGN_BULK_CREATE_OPERATION, status: 'processing',
    } as any, 'sweep owns failed');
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

    // No paid bytes land in the bucket at all.
    expect(storageService.assertWithinQuota).toHaveBeenCalledWith('org-1', PNG_BYTES.length);
    expect(localAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(localAdapter.removeFile).not.toHaveBeenCalled();
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
  });

  it('removes the just-written persisted local image when its save is refused', async () => {
    const { service, aiSettings, localAdapter, fileService, job } = makeService();
    fileService.saveGeneratedMedia.mockRejectedValueOnce(quotaRefusal());
    seedPayload([{ name: 'Only', image: '/uploads/org/uploaded.png' }]);

    await service.processBulkCreate('job-1');

    // The first save is the row image persisted from /uploads/, before any
    // render or archive is produced; its object is discarded on refusal.
    expect(fileService.saveGeneratedMedia.mock.calls[0][1].name).toBe('uploaded.png');
    expect(localAdapter.removeFile).toHaveBeenCalledWith('/uploads/org/artifact-1');
    const failed = aiSettings.claimMediaJobStatus.mock.calls.find(([, , , to]) => to === 'failed')?.[4];
    expect(failed?.error).toEqual(expect.stringContaining('storage limit'));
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
    const { service, aiSettings, fileService, localAdapter, job } = makeService();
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
    expect(job.status).toBe('failed');
  });
});
