import { describe, it, expect, vi, beforeEach } from 'vitest';
import { unzipSync } from 'fflate';
import sharp from 'sharp';

const h = vi.hoisted(() => ({ enabled: true, send: vi.fn() }));

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: (...args: any[]) => h.send(...args) },
  isInngestEnabled: () => h.enabled,
}));

const redisMock = vi.hoisted(() => ({
  get: vi.fn().mockResolvedValue(null),
  set: vi.fn().mockResolvedValue('OK'),
  del: vi.fn().mockResolvedValue(1),
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: redisMock,
}));

import {
  createDesignExportBundleCache,
  DesignExportService,
  DESIGN_EXPORT_MAX_ASSET_BYTES,
} from './design-export.service';
import { DesignRenderService } from '@postmill-ai/nestjs-libraries/media/design-render/design-render.service';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import { DESIGNER_DOC_VERSION } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import { parsePostmillFile, POSTMILL_FORMAT_VERSION } from '@postmill-ai/nestjs-libraries/media/designer-doc/postmill-file';

// 1x1 transparent PNG.
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);
// Minimal TTF magic for the sniffer.
const TTF_BYTES = Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x0a, 0x00, 0x80, 0x00, 0x03, 0x00, 0x10]);

const docWithMedia = () =>
  ({
    version: DESIGNER_DOC_VERSION,
    mode: 'image',
    outputs: [
      {
        id: 'out-1',
        formatId: 'square',
        name: 'Square',
        width: 1080,
        height: 1080,
        background: '#ffffff',
        children: [
          {
            id: 'el-1',
            type: 'image',
            x: 0,
            y: 0,
            width: 400,
            height: 300,
            rotation: 0,
            opacity: 1,
            locked: false,
            hidden: false,
            fileId: 'file-1',
            src: '/uploads/org-1/aaaa.png',
          },
          {
            id: 'el-2',
            type: 'text',
            x: 0,
            y: 0,
            width: 300,
            height: 60,
            rotation: 0,
            opacity: 1,
            locked: false,
            hidden: false,
            text: 'Hello',
            fontFamily: 'Acme',
          },
        ],
      },
    ],
  }) as any;

const docWithAssetIds = (...fileIds: string[]) => {
  const doc = docWithMedia();
  doc.outputs[0].children = [
    ...fileIds.map((fileId, index) => ({
      id: `asset-${index}`,
      type: 'image',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      fileId,
      src: `/uploads/org-1/${fileId}.png`,
    })),
    ...doc.outputs[0].children.filter((child: any) => child.type === 'text'),
  ];
  return doc;
};

const makeService = (over: {
  design?: any;
  template?: any;
  files?: Record<string, any>;
  customFonts?: any[];
  job?: any;
  payload?: any;
  claimed?: boolean;
  designRenderService?: any;
  designPreviewService?: any;
} = {}) => {
  const lifecycle = { createPendingJob: vi.fn(async (p: any) => ({ id: 'job-1', status: 'pending', ...p })) };
  // Clone the fixture: the claim mock mutates the row it returns, and the shared
  // `pendingExportJob` object must not leak status between tests.
  const job = over.job ? { ...over.job } : null;
  const aiSettings = {
    getMediaJobById: vi.fn(async (_org: string, id: string) => (id === 'job-1' ? job : null)),
    getMediaJobByIdUnscoped: vi.fn(async (id: string) => (id === 'job-1' ? job : null)),
    updateMediaJob: vi.fn(async () => undefined),
    claimMediaJobStatus: vi.fn(
      async (
        _org: string,
        id: string,
        from: string[],
        to: string,
        patch?: Record<string, unknown>
      ) => {
        if (id !== 'job-1') return 0;
        // Enqueue-failure paths don't seed a job fixture; keep their claim
        // succeeding as before while terminal-processExport tests exercise
        // the status check and patch mutation.
        if (!job) return 1;
        if (!from.includes(job.status)) return 0;
        job.status = to;
        Object.assign(job, patch ?? {});
        return 1;
      }
    ),
  };
  const designService = {
    getDesign: vi.fn(async () => over.design ?? null),
    getTemplate: vi.fn(async () => over.template ?? null),
    regenPreviews: vi.fn(async () => ({})),
  };
  const fileService = {
    getFileById: vi.fn(async (_org: string, id: string) => over.files?.[id] ?? null),
    getFileRecordsByIds: vi.fn(async (_org: string, ids: string[]) =>
      ids.map((id) => over.files?.[id]).filter(Boolean)
    ),
    saveGeneratedMedia: vi.fn(async (_org: string, data: any) => ({ id: 'artifact-file-1', ...data })),
    saveMediaInformation: vi.fn(async () => ({})),
    deleteFile: vi.fn(async () => undefined),
    discardDesignExportArtifacts: vi.fn(async () => 0),
  };
  const assetAdapter = { readFile: vi.fn(async () => PNG_BYTES) };
  const localAdapter = {
    readFile: vi.fn(async () => TTF_BYTES),
    writeBuffer: vi.fn(async () => 'https://host.test/uploads/org-1/artifact.zip'),
    removeFile: vi.fn(async () => undefined),
  };
  const storageService = {
    resolveAdapterForFolder: vi.fn(async () => assetAdapter),
    resolveAdapterForFile: vi.fn(async () => ({ adapter: assetAdapter, configId: null })),
    getLocalAdapterForOrg: vi.fn(async () => localAdapter),
    assertWithinQuota: vi.fn(async () => undefined),
  };
  const brandsService = {
    getCustomFonts: vi.fn(async () => over.customFonts ?? []),
  };
  const designPreviewService = over.designPreviewService ?? {
    renderPreviewBuffer: vi.fn(async () => {
      throw new Error('No preview fixture');
    }),
  };
  const designRenderService = over.designRenderService ?? {
    renderPageToFormat: vi.fn(async () => ({
      bytes: await sharp(PNG_BYTES).jpeg({ quality: 92 }).toBuffer(),
      mime: 'image/jpeg',
      extension: 'jpg',
    })),
  };
  const notificationService = { notify: vi.fn(async (_options: any) => undefined) };

  const service = new DesignExportService(
    lifecycle as any,
    aiSettings as any,
    designService as any,
    new DesignerDocService(),
    fileService as any,
    storageService as any,
    brandsService as any,
    designRenderService as any,
    designPreviewService as any,
    notificationService as any
  );

  return { service, lifecycle, aiSettings, designService, fileService, assetAdapter, localAdapter, brandsService, storageService, designRenderService, designPreviewService, notificationService, job };
};

const pendingExportJob = {
  id: 'job-1',
  organizationId: 'org-1',
  provider: 'design-export',
  status: 'pending',
};

describe('DesignExportService.enqueueExport', () => {
  beforeEach(() => {
    h.enabled = true;
    h.send.mockReset();
    redisMock.get.mockReset().mockResolvedValue(null);
    redisMock.set.mockReset().mockResolvedValue('OK');
    redisMock.del.mockReset().mockResolvedValue(1);
  });

  it('creates an uncosted design-export job, stashes the payload, and dispatches a deterministic event', async () => {
    const { service, lifecycle } = makeService({ design: { id: 'd1', name: 'Hero', doc: docWithMedia() } });
    // Pin the clock so the expected minute bucket cannot roll between dispatch
    // and the assertion (the previous flake).
    const now = Date.UTC(2026, 0, 1, 0, 0, 30);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);

    const res = await service
      .enqueueExport('org-1', 'user-1', { kind: 'design', id: 'd1' })
      .finally(() => nowSpy.mockRestore());

    expect(res.id).toBe('job-1');
    expect(lifecycle.createPendingJob).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        userId: 'user-1',
        provider: 'design-export',
        costUsd: 0,
        creditType: 'none', // NO_CREDIT — exports never consume credits
      })
    );
    expect(redisMock.set).toHaveBeenCalledWith(
      'design-export:payload:job-1',
      expect.stringContaining('"sourceId":"d1"'),
      'EX',
      expect.any(Number)
    );
    expect(h.send).toHaveBeenCalledWith({
      name: 'media/design-export',
      data: { jobId: 'job-1' },
      id: `design-export-job-1-${Math.floor(now / 60000)}`,
    });
  });

  it('fails the pending job with the real error when the payload write fails', async () => {
    const { service, aiSettings } = makeService({ design: { id: 'd1', name: 'Hero', doc: docWithMedia() } });
    redisMock.set.mockRejectedValueOnce(new Error('Redis write failed'));

    await expect(
      service.enqueueExport('org-1', 'user-1', { kind: 'design', id: 'd1' })
    ).rejects.toThrow('Redis write failed');

    // No event was sent and the row must not stay pending for the sweep to
    // re-dispatch into a misleading "payload expired" failure.
    expect(h.send).not.toHaveBeenCalled();
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1',
      'job-1',
      ['pending'],
      'failed'
    );
    expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
      status: 'failed',
      error: 'Redis write failed',
    });
    expect(redisMock.del).toHaveBeenCalledWith('design-export:payload:job-1');
  });

  it('fails the pending job and drops the payload when dispatch rejects', async () => {
    const { service, aiSettings } = makeService({ design: { id: 'd1', name: 'Hero', doc: docWithMedia() } });
    h.send.mockRejectedValueOnce(new Error('Queue unavailable'));

    await expect(
      service.enqueueExport('org-1', 'user-1', { kind: 'design', id: 'd1' })
    ).rejects.toThrow('Queue unavailable');

    // Otherwise the still-written payload is picked up by the sweep and the
    // export completes after the member was told the POST failed.
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1',
      'job-1',
      ['pending'],
      'failed'
    );
    expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
      status: 'failed',
      error: 'Queue unavailable',
    });
    expect(redisMock.del).toHaveBeenCalledWith('design-export:payload:job-1');
  });

  it('does not overwrite a job a runner already owns when dispatch rejects', async () => {
    const { service, aiSettings } = makeService({ design: { id: 'd1', name: 'Hero', doc: docWithMedia() } });
    h.send.mockRejectedValueOnce(new Error('Queue unavailable'));
    aiSettings.claimMediaJobStatus.mockResolvedValueOnce(0);

    await expect(
      service.enqueueExport('org-1', 'user-1', { kind: 'design', id: 'd1' })
    ).rejects.toThrow('Queue unavailable');

    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    expect(redisMock.del).not.toHaveBeenCalled();
  });

  it('still fails the job when the payload cleanup cannot reach Redis', async () => {
    const { service, aiSettings } = makeService({ design: { id: 'd1', name: 'Hero', doc: docWithMedia() } });
    h.send.mockRejectedValueOnce(new Error('Queue unavailable'));
    redisMock.del.mockRejectedValueOnce(new Error('Redis unavailable'));

    await expect(
      service.enqueueExport('org-1', 'user-1', { kind: 'design', id: 'd1' })
    ).rejects.toThrow('Queue unavailable');

    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1',
      'job-1',
      ['pending'],
      'failed'
    );
    expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
      status: 'failed',
      error: 'Queue unavailable',
    });
  });

  it('surfaces the original enqueue error when recording the failure also fails', async () => {
    const { service, aiSettings } = makeService({ design: { id: 'd1', name: 'Hero', doc: docWithMedia() } });
    h.send.mockRejectedValueOnce(new Error('Queue unavailable'));
    aiSettings.claimMediaJobStatus.mockRejectedValueOnce(new Error('Database unavailable'));

    await expect(
      service.enqueueExport('org-1', 'user-1', { kind: 'design', id: 'd1' })
    ).rejects.toThrow('Queue unavailable');
  });

  it('404s at enqueue time for a design the org cannot see', async () => {
    const { service } = makeService({ design: null });
    await expect(
      service.enqueueExport('org-1', 'user-1', { kind: 'design', id: 'nope' })
    ).rejects.toThrow('Design not found');
  });
});

describe('DesignExportService.processExport', () => {
  beforeEach(() => {
    h.enabled = true;
    h.send.mockReset();
    redisMock.set.mockClear();
    redisMock.set.mockResolvedValue('OK');
  });

  const primePayload = (payload: any) => {
    redisMock.get.mockImplementation(async (key: string) =>
      key === 'design-export:payload:job-1' ? JSON.stringify(payload) : null
    );
  };

  it('no-ops for a job that is not pending', async () => {
    const { service, aiSettings } = makeService({ job: { ...pendingExportJob, status: 'completed' } });
    await service.processExport('job-1');
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
  });

  it('fails a genuinely expired payload through the pending→failed claim and notifies the initiator', async () => {
    const { service, aiSettings, notificationService } = makeService({
      job: { ...pendingExportJob, userId: 'user-1' },
    });
    redisMock.get.mockResolvedValue(null);

    await service.processExport('job-1');

    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1',
      'job-1',
      ['pending'],
      'failed',
      { error: 'Export payload expired — please re-export the design' }
    );
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        category: 'media',
        title: 'Design export failed',
        message: expect.stringContaining('payload expired'),
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true, comms: false },
        metadata: expect.objectContaining({ mediaJobId: 'job-1', exportOutcome: 'failed' }),
      })
    );
  });

  it('does not fail a job another path already finished when the payload expired', async () => {
    const { service, aiSettings, notificationService } = makeService({
      job: { ...pendingExportJob, userId: 'user-1' },
    });
    redisMock.get.mockResolvedValue(null);
    // The row moved off `pending` after our read — a runner that read the
    // payload before the TTL expired completed it (or is still processing).
    // The late expiry claim must lose and preserve that outcome.
    aiSettings.claimMediaJobStatus.mockResolvedValueOnce(0);

    await service.processExport('job-1');

    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1',
      'job-1',
      ['pending'],
      'failed',
      { error: 'Export payload expired — please re-export the design' }
    );
    // No unconditional write may overwrite the recorded terminal state.
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('no-ops when another runner holds the claim', async () => {
    const { service, aiSettings, notificationService } = makeService({
      job: { ...pendingExportJob, userId: 'user-1' },
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1', userId: 'user-1' });
    // Claim SET NX loses (returns null).
    redisMock.set.mockImplementation(async (key: string) =>
      key === 'design-export:claim:job-1' ? null : 'OK'
    );

    await service.processExport('job-1');

    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('does not start the export when the pending→processing claim lost a race', async () => {
    const { service, aiSettings, localAdapter } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });
    // Another path already moved the row off `pending` after our read.
    aiSettings.claimMediaJobStatus.mockResolvedValueOnce(0);

    await service.processExport('job-1');

    expect(localAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledTimes(1);
  });

  it('does not late-complete a job the sweep already failed, and drops the orphaned artifact', async () => {
    const { service, aiSettings, localAdapter, fileService, notificationService, job } = makeService({
      job: { ...pendingExportJob, userId: 'user-1' },
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
    });
    // The sweep fails the job while the runner is finishing: only the
    // pending→processing claim succeeds, the terminal →completed claim loses.
    const claim = aiSettings.claimMediaJobStatus.getMockImplementation()!;
    aiSettings.claimMediaJobStatus.mockImplementation(async (org, id, from, to, patch) => {
      if (to === 'completed') {
        job.status = 'failed';
        return 0;
      }
      return claim(org, id, from, to, patch);
    });
    primePayload({ organizationId: 'org-1', userId: 'user-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    // The artifact was built, but a job declared dead must not be resurrected —
    // no completed write, no ready notice, no thumbnail attach, and no
    // orphaned File row.
    expect(localAdapter.writeBuffer).toHaveBeenCalled();
    expect(fileService.discardDesignExportArtifacts).toHaveBeenCalledWith(
      'org-1',
      'job-1',
      'artifact-file-1'
    );
    expect(fileService.saveMediaInformation).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
  });

  it('leaves an already-recorded failure alone when the runner also errors', async () => {
    const { service, aiSettings, localAdapter, notificationService } = makeService({
      job: { ...pendingExportJob, userId: 'user-1' },
      design: { id: 'd1', name: 'Huge', doc: docWithMedia() },
      files: {
        'file-1': {
          id: 'file-1',
          folderId: null,
          path: 'p',
          originalName: 'big.mp4',
          name: 'big.mp4',
          fileSize: DESIGN_EXPORT_MAX_ASSET_BYTES + 1,
        },
      },
    });
    const claim = aiSettings.claimMediaJobStatus.getMockImplementation()!;
    aiSettings.claimMediaJobStatus.mockImplementation(async (org, id, from, to, patch) =>
      to === 'failed' ? 0 : claim(org, id, from, to, patch)
    );
    primePayload({ organizationId: 'org-1', userId: 'user-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(localAdapter.writeBuffer).not.toHaveBeenCalled();
    // A losing →failed write keeps the recorded outcome (and its one notice).
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
  });

  it('bundles assets + fonts and completes with the artifact path', async () => {
    const { service, aiSettings, localAdapter, fileService, designRenderService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {
        'file-1': {
          id: 'file-1',
          folderId: null,
          path: 'https://host.test/uploads/org-1/aaaa.png',
          originalName: 'hero.png',
          name: 'hero.png',
          fileSize: PNG_BYTES.length,
        },
      },
      customFonts: [
        {
          family: 'Acme',
          fileId: 'font-file',
          path: 'https://host.test/uploads/org-1/acme.ttf',
          weights: [700],
          italic: true,
        },
        { family: 'Unused', fileId: 'f2', path: 'x', weights: [400] },
      ],
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    // Artifact written + registered + job completed with its path.
    expect(localAdapter.writeBuffer).toHaveBeenCalledTimes(1);
    const artifact: Buffer = localAdapter.writeBuffer.mock.calls[0][0];
    expect(fileService.saveGeneratedMedia).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ name: 'Hero.pdesign', type: 'document', fileSize: artifact.length })
    );
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1', 'job-1', ['processing'], 'completed',
      { artifactUrl: 'https://host.test/uploads/org-1/artifact.zip', error: null }
    );

    // The bundle parses back: manifest matches contents, doc verbatim.
    const parsed = parsePostmillFile(artifact);
    expect(parsed.manifest.formatVersion).toBe(POSTMILL_FORMAT_VERSION);
    expect(parsed.manifest.assets).toEqual({
      'file-1': {
        path: 'assets/file-1.png',
        mime: 'image/png',
        originalName: 'hero.png',
        size: PNG_BYTES.length,
      },
    });
    expect(parsed.manifest.fonts).toEqual([
      { family: 'Acme', weight: 700, italic: true, path: 'assets/fonts/Acme-700i.ttf' },
    ]);
    expect(Buffer.from(parsed.assets.get('assets/file-1.png')!)).toEqual(PNG_BYTES);
    expect(Buffer.from(parsed.assets.get('assets/fonts/Acme-700i.ttf')!)).toEqual(TTF_BYTES);
    expect((parsed.doc as any).outputs[0].children[0].fileId).toBe('file-1'); // verbatim on export
    const entries = unzipSync(artifact);
    const jpeg = Buffer.from(entries['previews/output-1-page-1.jpg']);
    expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(await sharp(jpeg).metadata()).toMatchObject({ width: 1, height: 1, format: 'jpeg' });
    expect(designRenderService.renderPageToFormat).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'image' }),
      0,
      { orgId: 'org-1' },
      0,
      'jpeg',
    );
  });

  it('notifies the initiating member when the export completes', async () => {
    const { service, notificationService } = makeService({
      job: { ...pendingExportJob, userId: 'user-1' },
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
    });
    primePayload({ organizationId: 'org-1', userId: 'user-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        category: 'media',
        title: 'Design file ready',
        message: expect.stringContaining('Hero.pdesign'),
        link: '/files',
        // One member's job must not fan out to the whole org.
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true, comms: false },
        metadata: expect.objectContaining({ mediaJobId: 'job-1', exportOutcome: 'completed' }),
      })
    );
  });

  it('notifies the initiator when the export fails', async () => {
    const { service, notificationService } = makeService({
      job: { ...pendingExportJob, userId: 'user-1' },
      design: { id: 'd1', name: 'Huge', doc: docWithMedia() },
      files: {
        'file-1': {
          id: 'file-1',
          folderId: null,
          path: 'p',
          originalName: 'big.mp4',
          name: 'big.mp4',
          fileSize: DESIGN_EXPORT_MAX_ASSET_BYTES + 1,
        },
      },
    });
    primePayload({ organizationId: 'org-1', userId: 'user-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'media',
        title: 'Design export failed',
        message: expect.stringMatching(/over the 1 GB export ceiling/),
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true, comms: false },
        metadata: expect.objectContaining({ exportOutcome: 'failed' }),
      })
    );
  });

  it('never fails a completed export when the notification throws', async () => {
    const { service, aiSettings, notificationService } = makeService({
      job: { ...pendingExportJob, userId: 'user-1' },
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
    });
    notificationService.notify.mockRejectedValueOnce(new Error('notifications offline'));
    primePayload({ organizationId: 'org-1', userId: 'user-1', kind: 'design', sourceId: 'd1' });

    await expect(service.processExport('job-1')).resolves.toBeUndefined();

    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1',
      'job-1',
      ['processing'],
      'completed',
      expect.objectContaining({ artifactUrl: expect.any(String) })
    );
  });

  it('skips the notification when the job has no initiating user', async () => {
    const { service, notificationService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('fails the job with a clear message when assets exceed the 1 GB ceiling', async () => {
    const { service, aiSettings, localAdapter } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Huge', doc: docWithMedia() },
      files: {
        'file-1': {
          id: 'file-1',
          folderId: null,
          path: 'p',
          originalName: 'big.mp4',
          name: 'big.mp4',
          fileSize: DESIGN_EXPORT_MAX_ASSET_BYTES + 1,
        },
      },
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(localAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1', 'job-1', ['processing'], 'failed',
      { error: expect.stringMatching(/over the 1 GB export ceiling/), artifactUrl: null }
    );
  });

  // KAN-1701: the export gates the hosted meter before the paid write, and the
  // post-write save/discard helper covers the remaining race.
  it('refuses before writing when the hosted quota is already exhausted', async () => {
    const { service, aiSettings, localAdapter, fileService, storageService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
    });
    storageService.assertWithinQuota.mockRejectedValue(
      new Error('Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'),
    );
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(storageService.assertWithinQuota).toHaveBeenCalledWith('org-1', expect.any(Number));
    expect(localAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1', 'job-1', ['processing'], 'failed',
      { error: expect.stringContaining('storage limit'), artifactUrl: null }
    );
  });

  it('skips the thumbnail copy when the hosted meter refuses it', async () => {
    const designPreviewService = { renderPreviewBuffer: vi.fn(async () => PNG_BYTES) };
    const { service, aiSettings, localAdapter, fileService, storageService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
      designPreviewService,
    });
    storageService.assertWithinQuota
      .mockResolvedValueOnce(undefined) // the .pdesign artifact fits
      .mockRejectedValueOnce(
        new Error('Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'),
      );
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(localAdapter.writeBuffer).toHaveBeenCalledTimes(1);
    expect(localAdapter.removeFile).not.toHaveBeenCalled();
    expect(fileService.saveMediaInformation).not.toHaveBeenCalled();
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1', 'job-1', ['processing'], 'completed',
      { artifactUrl: 'https://host.test/uploads/org-1/artifact.zip', error: null }
    );
  });

  // KAN-1701: saveGeneratedMedia runs the hosted-quota gate while persisting the
  // row, after the .pdesign zip is already in tenant storage. A refusal there
  // must not leave the written object behind.
  it('removes the just-written export artifact when the save is refused', async () => {
    const { service, aiSettings, localAdapter, fileService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
    });
    fileService.saveGeneratedMedia.mockRejectedValue(
      new Error('Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'),
    );
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(localAdapter.writeBuffer).toHaveBeenCalled();
    expect(localAdapter.removeFile).toHaveBeenCalledWith(
      'https://host.test/uploads/org-1/artifact.zip',
    );
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1', 'job-1', ['processing'], 'failed',
      { error: 'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.', artifactUrl: null }
    );
  });

  it('removes the copied thumbnail when its metadata save fails', async () => {
    const designPreviewService = { renderPreviewBuffer: vi.fn(async () => PNG_BYTES) };
    const { service, aiSettings, localAdapter, fileService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
      designPreviewService,
    });
    let writeNumber = 0;
    localAdapter.writeBuffer.mockImplementation(async () =>
      ++writeNumber === 1
        ? 'https://host.test/uploads/org-1/artifact.zip'
        : 'https://host.test/uploads/org-1/thumb.png',
    );
    fileService.saveMediaInformation.mockRejectedValue(new Error('metadata down'));
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(localAdapter.removeFile).toHaveBeenCalledWith(
      'https://host.test/uploads/org-1/thumb.png',
    );
    // The thumbnail is best-effort: the export itself still completes.
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1', 'job-1', ['processing'], 'completed',
      { artifactUrl: 'https://host.test/uploads/org-1/artifact.zip', error: null }
    );
  });

  it('skips referenced files that no longer resolve instead of failing', async () => {
    const { service, aiSettings, localAdapter } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {}, // file-1 gone
      customFonts: [],
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    const artifact: Buffer = localAdapter.writeBuffer.mock.calls[0][0];
    const parsed = parsePostmillFile(artifact);
    expect(parsed.manifest.assets).toBeUndefined();
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1', 'job-1', ['processing'], 'completed', expect.anything()
    );
  });

  it('includes a full-size JPG for every static output and carousel page', async () => {
    const designRenderService = new DesignRenderService({
      loadOrgFonts: vi.fn(async () => undefined),
      loadCuratedFonts: vi.fn(async () => undefined),
    } as any);
    const { service } = makeService({ files: {}, customFonts: [], designRenderService });
    const doc = {
      version: DESIGNER_DOC_VERSION,
      mode: 'image',
      outputs: [{
        id: 'out-1', name: 'Square', width: 32, height: 48,
        background: '#ffffff', children: [],
        pages: [{ id: 'page-2', children: [] }],
      }, {
        id: 'out-2', name: 'Landscape', width: 64, height: 24,
        background: '#ff0000', children: [], pages: [],
      }],
    } as any;

    const bundle = await service.buildBundleForDoc('org-1', 'job-1', 'Campaign', doc);
    const entries = unzipSync(bundle.bytes);
    const previewNames = [
      'previews/output-1-page-1.jpg',
      'previews/output-1-page-2.jpg',
      'previews/output-2-page-1.jpg',
    ];

    expect(Object.keys(entries).filter((name) => name.startsWith('previews/'))).toEqual(previewNames);
    for (const [index, name] of previewNames.entries()) {
      const dimensions = index === 2 ? { width: 64, height: 24 } : { width: 32, height: 48 };
      expect(await sharp(entries[name]).metadata()).toMatchObject({ ...dimensions, format: 'jpeg' });
    }
  });

  it('fails an image export instead of silently omitting a requested JPG', async () => {
    const { service, aiSettings, localAdapter, designRenderService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
    });
    designRenderService.renderPageToFormat.mockRejectedValueOnce(new Error('JPEG renderer unavailable'));
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(localAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1', 'job-1', ['processing'], 'failed', { error: 'JPEG renderer unavailable', artifactUrl: null }
    );
  });

  it('keeps the artifact when the completion claim commits and then throws', async () => {
    const { service, aiSettings, fileService, job } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });
    const defaultClaim = aiSettings.claimMediaJobStatus.getMockImplementation()!;
    aiSettings.claimMediaJobStatus.mockImplementation(
      async (org: string, id: string, from: string[], to: string, data: any = {}) => {
        const count = await defaultClaim(org, id, from, to, data);
        if (to === 'completed') throw new Error('database connection lost');
        return count;
      }
    );

    await service.processExport('job-1');

    expect(fileService.saveGeneratedMedia).toHaveBeenCalled();
    expect(job?.status).toBe('completed');
    expect(job?.artifactUrl).toBe('https://host.test/uploads/org-1/artifact.zip');
    expect(fileService.discardDesignExportArtifacts).not.toHaveBeenCalled();
  });

  it('fails and discards when the completion claim throws without committing', async () => {
    const { service, aiSettings, fileService, job } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });
    const defaultClaim = aiSettings.claimMediaJobStatus.getMockImplementation()!;
    aiSettings.claimMediaJobStatus.mockImplementation(
      async (org: string, id: string, from: string[], to: string, data: any = {}) => {
        if (to === 'completed') throw new Error('database connection lost');
        return defaultClaim(org, id, from, to, data);
      }
    );

    await service.processExport('job-1');

    expect(fileService.saveGeneratedMedia).toHaveBeenCalled();
    expect(job?.status).toBe('failed');
    expect(job?.artifactUrl).toBeNull();
    expect(fileService.discardDesignExportArtifacts).toHaveBeenCalledWith('org-1', 'job-1');
  });

  it('discards only this runner’s artifact when the completion claim is lost', async () => {
    const { service, aiSettings, fileService, job } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });
    const defaultClaim = aiSettings.claimMediaJobStatus.getMockImplementation()!;
    aiSettings.claimMediaJobStatus.mockImplementation(
      async (org: string, id: string, from: string[], to: string, data: any = {}) => {
        if (to === 'completed') {
          // The sweep failed the job while this runner was still exporting.
          job!.status = 'failed';
          return 0;
        }
        return defaultClaim(org, id, from, to, data);
      }
    );

    await service.processExport('job-1');

    expect(fileService.discardDesignExportArtifacts).toHaveBeenCalledWith(
      'org-1',
      'job-1',
      'artifact-file-1'
    );
  });

  it('keeps the artifact when the job completed after the runner failed', async () => {
    const { service, fileService, aiSettings } = makeService({ job: pendingExportJob });
    aiSettings.getMediaJobByIdUnscoped.mockResolvedValueOnce({
      ...pendingExportJob,
      status: 'completed',
    });

    await service.discardArtifact('org-1', 'job-1');

    expect(fileService.discardDesignExportArtifacts).not.toHaveBeenCalled();
  });

  it('leaves the artifact for the sweep when the failure itself cannot be recorded', async () => {
    const { service, aiSettings, fileService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });
    const defaultClaim = aiSettings.claimMediaJobStatus.getMockImplementation()!;
    aiSettings.claimMediaJobStatus.mockImplementation(
      async (org: string, id: string, from: string[], to: string, data: any = {}) => {
        if (to === 'completed') throw new Error('completion claim lost');
        if (to === 'failed') throw new Error('failure claim lost');
        return defaultClaim(org, id, from, to, data);
      }
    );

    await expect(service.processExport('job-1')).rejects.toThrow('failure claim lost');

    // The row is still processing, so the sweep will retry the failure and
    // discard the artifact rather than deleting it behind a possibly-completed job.
    expect(fileService.discardDesignExportArtifacts).not.toHaveBeenCalled();
  });

  it('exports a template source', async () => {
    const { service, designService, aiSettings } = makeService({
      job: pendingExportJob,
      template: { id: 't1', name: 'Tpl', doc: docWithMedia() },
      files: {},
    });
    primePayload({ organizationId: 'org-1', kind: 'template', sourceId: 't1' });

    await service.processExport('job-1');

    expect(designService.getTemplate).toHaveBeenCalledWith('org-1', 't1');
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1', 'job-1', ['processing'], 'completed', expect.anything()
    );
  });

  it('stores video mode and the primary output duration on the exported File', async () => {
    const doc = {
      version: DESIGNER_DOC_VERSION,
      mode: 'video',
      outputs: [{
        id: 'out-video',
        formatId: 'reel',
        name: 'Reel',
        width: 1080,
        height: 1920,
        fps: 30,
        durationMs: 12345,
        tracks: [],
      }],
    };
    const { service, fileService, designRenderService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Video', doc },
      files: {},
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(fileService.saveGeneratedMedia).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({
        metadata: expect.objectContaining({
          source: 'design-export',
          kind: 'design',
          designId: 'd1',
          mode: 'video',
          durationMs: 12345,
        }),
      })
    );
    expect(designRenderService.renderPageToFormat).not.toHaveBeenCalled();
  });

  it('copies the design preview as the artifact thumbnail and links the metadata to the source', async () => {
    const { service, aiSettings, localAdapter, fileService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia(), previewFileId: 'preview-1' },
      files: {
        'file-1': {
          id: 'file-1',
          folderId: null,
          path: 'https://host.test/uploads/org-1/aaaa.png',
          originalName: 'hero.png',
          name: 'hero.png',
          fileSize: PNG_BYTES.length,
        },
        'preview-1': {
          id: 'preview-1',
          folderId: null,
          path: 'https://host.test/uploads/org-1/preview.png',
          name: 'preview.png',
          fileSize: PNG_BYTES.length,
        },
      },
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    // Zip artifact + preview copy.
    expect(localAdapter.writeBuffer).toHaveBeenCalledTimes(2);
    expect(localAdapter.writeBuffer.mock.calls[1][1]).toBe('image/png');
    const copiedPath = localAdapter.writeBuffer.mock.results[1].value
      ? await localAdapter.writeBuffer.mock.results[1].value
      : undefined;
    expect(fileService.saveMediaInformation).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ id: 'artifact-file-1', thumbnail: copiedPath })
    );
    expect(fileService.saveGeneratedMedia).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({
        metadata: {
          source: 'design-export',
          mediaJobId: 'job-1',
          mime: 'application/zip',
          kind: 'design',
          designId: 'd1',
          mode: 'image',
        },
      })
    );
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1', 'job-1', ['processing'], 'completed', expect.anything()
    );
  });

  it('renders an export thumbnail when the source has no preview file', async () => {
    const { service, localAdapter, fileService, designPreviewService, designService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
    });
    designPreviewService.renderPreviewBuffer.mockResolvedValue(PNG_BYTES);
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(designPreviewService.renderPreviewBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'image' }),
      { orgId: 'org-1' }
    );
    expect(localAdapter.writeBuffer).toHaveBeenCalledTimes(2);
    expect(localAdapter.writeBuffer.mock.calls[1][0]).toEqual(PNG_BYTES);
    expect(localAdapter.writeBuffer.mock.calls[1][1]).toBe('image/png');
    expect(fileService.saveMediaInformation).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ id: 'artifact-file-1', thumbnail: expect.any(String) })
    );
    expect(designService.regenPreviews).toHaveBeenCalledWith('org-1', {
      designIds: ['d1'], templateIds: [],
    });
  });

  it('completes without a thumbnail when the source has no preview file and rendering fails', async () => {
    const { service, aiSettings, localAdapter, fileService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia() },
      files: {},
      customFonts: [],
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(localAdapter.writeBuffer).toHaveBeenCalledTimes(1);
    expect(fileService.saveMediaInformation).not.toHaveBeenCalled();
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1', 'job-1', ['processing'], 'completed', expect.anything()
    );
  });

  it('still completes when the preview bytes cannot be read', async () => {
    const { service, aiSettings, localAdapter, fileService } = makeService({
      job: pendingExportJob,
      design: { id: 'd1', name: 'Hero', doc: docWithMedia(), previewFileId: 'preview-1' },
      files: {
        'preview-1': {
          id: 'preview-1',
          folderId: null,
          path: 'https://host.test/uploads/org-1/preview.png',
          name: 'preview.png',
          fileSize: PNG_BYTES.length,
        },
      },
      customFonts: [],
    });
    localAdapter.readFile.mockImplementation(async (p: string) => {
      if (p.includes('preview')) throw new Error('object gone');
      return PNG_BYTES;
    });
    primePayload({ organizationId: 'org-1', kind: 'design', sourceId: 'd1' });

    await service.processExport('job-1');

    expect(fileService.saveMediaInformation).not.toHaveBeenCalled();
    expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
      'org-1', 'job-1', ['processing'], 'completed', expect.anything()
    );
  });
});

describe('DesignExportService.buildBundleForDoc', () => {
  it('batches referenced asset lookups once per document and preserves doc order', async () => {
    const files = {
      'file-a': {
        id: 'file-a', folderId: null, path: '/uploads/org-1/a.png',
        originalName: 'a.png', name: 'a.png', fileSize: PNG_BYTES.length,
      },
      'file-b': {
        id: 'file-b', folderId: null, path: '/uploads/org-1/b.png',
        originalName: 'b.png', name: 'b.png', fileSize: PNG_BYTES.length,
      },
      'file-c': {
        id: 'file-c', folderId: null, path: '/uploads/org-1/c.png',
        originalName: 'c.png', name: 'c.png', fileSize: PNG_BYTES.length,
      },
    };
    const { service, fileService, assetAdapter } = makeService({ files });
    // Prisma does not guarantee `id IN (...)` order; the bundle must restore it.
    fileService.getFileRecordsByIds.mockImplementationOnce(async (_org: string, ids: string[]) =>
      [...ids].reverse().map((id) => files[id]).filter(Boolean)
    );

    const bundle = await service.buildBundleForDoc(
      'org-1', 'job-1', 'Multi', docWithAssetIds('file-a', 'file-b', 'file-c'),
    );

    expect(fileService.getFileRecordsByIds).toHaveBeenCalledTimes(1);
    expect(fileService.getFileRecordsByIds).toHaveBeenCalledWith(
      'org-1', ['file-a', 'file-b', 'file-c'],
    );
    expect(fileService.getFileById).not.toHaveBeenCalled();
    expect(assetAdapter.readFile).toHaveBeenCalledTimes(3);
    const parsed = parsePostmillFile(bundle.bytes);
    expect(Object.keys(parsed.manifest.assets!)).toEqual(['file-a', 'file-b', 'file-c']);
    for (const id of ['file-a', 'file-b', 'file-c']) {
      expect(parsed.assets.get(`assets/${id}.png`)).toBeDefined();
    }
  });

  it('deduplicates shared asset lookups, reads, and fonts across per-design archives', async () => {
    const { service, fileService, assetAdapter, localAdapter } = makeService({
      files: {
        'file-1': {
          id: 'file-1', folderId: null, path: '/uploads/org-1/aaaa.png',
          originalName: 'hero.png', name: 'hero.png', fileSize: PNG_BYTES.length,
        },
        'file-2': {
          id: 'file-2', folderId: null, path: '/uploads/org-1/bbbb.png',
          originalName: 'logo.png', name: 'logo.png', fileSize: PNG_BYTES.length,
        },
      },
      customFonts: [{
        family: 'Acme', fileId: 'font-file', path: '/uploads/org-1/acme.ttf', weights: [700], italic: true,
      }],
    });
    const cache = createDesignExportBundleCache();
    const doc = docWithAssetIds('file-1', 'file-2');

    const first = await service.buildBundleForDoc(
      'org-1', 'job-1', 'First', doc, '/uploads/org-1/preview.png', cache,
    );
    const second = await service.buildBundleForDoc(
      'org-1', 'job-1', 'Second', doc, '/uploads/org-1/preview.png', cache,
    );

    expect(fileService.getFileRecordsByIds).toHaveBeenCalledTimes(1);
    expect(fileService.getFileRecordsByIds).toHaveBeenCalledWith('org-1', ['file-1', 'file-2']);
    expect(fileService.getFileById).not.toHaveBeenCalled();
    expect(assetAdapter.readFile).toHaveBeenCalledTimes(2);
    expect(localAdapter.readFile).toHaveBeenCalledOnce();
    for (const bundle of [first, second]) {
      const parsed = parsePostmillFile(bundle.bytes);
      expect(parsed.assets.get('assets/file-1.png')).toBeDefined();
      expect(parsed.assets.get('assets/file-2.png')).toBeDefined();
      expect(parsed.assets.get('assets/fonts/Acme-700i.ttf')).toBeDefined();
    }
  });
});

describe('DesignExportService.getJob', () => {
  it('never returns another org\'s job or a non-export job', async () => {
    const { service } = makeService({ job: pendingExportJob });
    expect(await service.getJob('org-1', 'job-1')).toMatchObject({ id: 'job-1' });
    expect(await service.getJob('org-2', 'job-1')).toBeNull();

    const other = makeService({ job: { ...pendingExportJob, provider: 'chromium-ffmpeg' } });
    expect(await other.service.getJob('org-1', 'job-1')).toBeNull();
  });
});
