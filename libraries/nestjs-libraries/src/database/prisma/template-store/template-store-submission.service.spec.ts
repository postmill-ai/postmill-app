import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { createHash } from 'crypto';
import { FormData } from 'undici';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';
import { TemplateStoreSubmissionService, TEMPLATE_STORE_QUEUED_TIMEOUT_MS } from './template-store-submission.service';
import { TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS } from '@postmill-ai/helpers/utils/template.store.submission.retention';

const lockState = vi.hoisted(() => ({ held: new Map<string, string>() }));
vi.mock('@postmill-ai/nestjs-libraries/redis/redis-lock', () => ({
  acquireLockWithOwner: vi.fn(async (key: string) => {
    if (lockState.held.has(key)) return null;
    lockState.held.set(key, key);
    return key;
  }),
  releaseLock: vi.fn(async (key: string, owner: string) => {
    if (lockState.held.get(key) === owner) lockState.held.delete(key);
  }),
}));

const inngestState = vi.hoisted(() => ({ enabled: false, sent: [] as Array<{ name: string; data: { submissionId: string } }> }));
vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: vi.fn(async (event: any) => { inngestState.sent.push(event); }) },
  isInngestEnabled: () => inngestState.enabled,
}));

const archive = Buffer.from('exact-archive-bytes');
const renderBytes = Buffer.from('exact-render-bytes');
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const response = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: vi.fn(async () => body),
});

function fixture(overrides: Record<string, unknown> = {}) {
  const submission: any = {
    id: 'sub-1',
    organizationId: 'org-1',
    designId: 'design-1',
    submittedByUserId: 'user-1',
    sourceName: 'Launch',
    sourceDoc: { version: 17, mode: 'image', outputs: [] },
    metadataJson: JSON.stringify({ name: 'Launch template' }),
    sellerAgreementVersion: 'agreement-1',
    idempotencyKey: 'stable-key',
    mode: 'image',
    status: 'ready',
    storeTemplateId: null,
    storeOrigin: 'https://templates.postmill.ai',
    storeAccountId: 'store-account-1',
    archivePath: 'archive.pdesign',
    archiveSha256: sha256(archive),
    archiveBytes: archive.length,
    reservedBytes: 0,
    renders: [],
    attempts: 0,
    nextAttemptAt: null,
    expiresAt: new Date(Date.now() + 10000),
    createdAt: new Date(),
    updatedAt: new Date(Date.now() - 600000),
    ...overrides,
  };
  const repository = {
    findPairing: vi.fn(async () => ({ needsRepair: false, storeOrigin: 'https://templates.postmill.ai', storeAccountId: 'store-account-1', scopes: 'profile:read templates:publish' })),
    pendingSubmissions: vi.fn(async () => [submission]),
    stalledSubmissions: vi.fn(async () => []),
    expiredSubmissions: vi.fn(async () => []),
    cleanupPendingSubmissions: vi.fn(async () => []),
    findSubmission: vi.fn(async () => submission),
    findSubmissionById: vi.fn(async () => submission),
    activeSubmissionForDesign: vi.fn(async () => null),
    latestSubmission: vi.fn(async () => submission),
    activeArtifactSubmissions: vi.fn(async () => []),
    createSubmission: vi.fn(async (data) => Object.assign(submission, { status: 'queued', ...data })),
    updateSubmission: vi.fn(async (_org, _id, data) => {
      Object.assign(submission, data);
      return submission;
    }),
    transitionSubmission: vi.fn(async (_org, _id, expected, data) => {
      if (!expected.includes(submission.status)) return { count: 0 };
      Object.assign(submission, data);
      return { count: 1 };
    }),
    claimSubmission: vi.fn(async (_org, _id, _expected, status) => {
      submission.status = status;
      return { count: 1 };
    }),
  };
  const local = {
    type: 'LOCAL',
    readFile: vi.fn(async () => archive),
    writeBuffer: vi.fn(async () => 'archive.pdesign'),
    removeFile: vi.fn(async () => undefined),
  };
  const bound = {
    type: 'S3',
    readFile: vi.fn(async () => renderBytes),
    removeFile: vi.fn(async () => undefined),
  };
  const storage = {
    getLocalAdapterForOrg: vi.fn(async () => local),
    resolveAdapterForFolder: vi.fn(async () => local),
    resolveAdapterForFolderWithConfigId: vi.fn(async () => ({ adapter: local, configId: null })),
    resolveAdapterForFile: vi.fn(async () => ({ adapter: local, configId: null })),
    getBaseAdapterForOrg: vi.fn(async () => local),
    getAdapter: vi.fn(async () => bound),
    getOrgStoragePublicPrefixes: vi.fn(async () => [
      '/uploads/org-1/',
      'https://app.postmill.ai/uploads/org-1/',
    ]),
  };
  const files = {
    getHistoricalUploadOrigins: vi.fn(async () => []),
    getFileById: vi.fn(async () => ({
      id: 'file-1', folderId: null, path: 'missing-current.mp4', fileSize: renderBytes.length,
      metadata: { internal: 'design-submission', storageProviderId: 'bound-provider' },
    })),
    getSubmissionFileByJob: vi.fn(async () => null),
    hardDeleteFileRecord: vi.fn(async () => undefined),
  };
  const store = {
    request: vi.fn(),
    storeOrigin: vi.fn(() => 'https://templates.postmill.ai'),
  };
  const exports = { buildBundleForDoc: vi.fn(async () => ({ bytes: archive })) };
  const video = { enqueueRender: vi.fn(), getJob: vi.fn() };
  const brands = { getCustomFonts: vi.fn(async () => []) };
  const designs = { getDesign: vi.fn() };
  const designerDocs = { validate: vi.fn((doc) => doc) };
  const jobsReady = vi.fn(async () => undefined);
  const notifications = { notify: vi.fn(async () => undefined) };
  const service = new TemplateStoreSubmissionService(
    repository as any,
    store as any,
    designs as any,
    designerDocs as any,
    files as any,
    storage as any,
    exports as any,
    video as any,
    brands as any,
    notifications as any
  );
  return { service, submission, repository, local, bound, storage, files, store, exports, video, brands, designs, designerDocs, jobsReady, notifications };
}

const activeSubmissionStatuses = [
  'queued', 'rendering', 'packaging', 'ready', 'uploading', 'uncertain', 'awaiting_credits',
];

function createFlowFixture() {
  const f = fixture();
  const rows: any[] = [];
  f.designs.getDesign.mockImplementation(async (_org: string, designId: string) => ({
    id: designId,
    name: designId,
    doc: {
      version: 17,
      mode: 'video',
      outputs: [{ id: `${designId}-output`, durationMs: 1000, bitrateKbps: 4, tracks: [] }],
    },
  }));
  f.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));
  f.repository.activeSubmissionForDesign.mockImplementation(async (_org: string, designId: string) =>
    rows.find((row) => row.designId === designId && activeSubmissionStatuses.includes(row.status)) || null
  );
  f.repository.createSubmission.mockImplementation(async (data: any) => {
    const row = {
      ...f.submission,
      archiveBytes: 0,
      status: 'queued',
      createdAt: new Date(),
      updatedAt: new Date(),
      ...data,
      id: `sub-${rows.length + 1}`,
    };
    rows.push(row);
    return row;
  });
  f.repository.findSubmission.mockImplementation(async (_org: string, id: string) =>
    rows.find((row) => row.id === id) || f.submission
  );
  f.repository.findSubmissionById.mockImplementation(async (id: string) =>
    rows.find((row) => row.id === id) || f.submission
  );
  f.repository.transitionSubmission.mockImplementation(async (_org: string, id: string, expected: string[], data: any) => {
    const row = rows.find((candidate) => candidate.id === id);
    if (!row || !expected.includes(row.status)) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  });
  f.repository.updateSubmission.mockImplementation(async (_org: string, id: string, data: any) => {
    const row = rows.find((candidate) => candidate.id === id);
    if (!row) return f.submission;
    Object.assign(row, data);
    return row;
  });
  f.repository.activeArtifactSubmissions.mockImplementation(async () => rows
    .filter((row) => !['failed', 'cancelled', 'needs_reconciliation'].includes(row.status) && !row.storeTemplateId)
    .map((row) => ({
      archiveBytes: row.archiveBytes || 0,
      renders: row.renders || [],
      reservedBytes: row.reservedBytes || 0,
      sourceDoc: row.sourceDoc,
      mode: row.mode,
    }))
  );
  f.video.enqueueRender.mockImplementation(async (_org: string, args: any) => ({ id: `job-${args.outputIndex}` }));
  return { f, rows };
}

function videoSubmissionBody(designId: string) {
  return {
    designId,
    name: designId,
    categories: ['coffee'],
    offers: [{ licenseType: 'non_exclusive', priceCents: 100 }],
    sellerAgreementVersion: 'agreement-1',
  } as any;
}

beforeEach(() => {
  lockState.held.clear();
  inngestState.enabled = false;
  inngestState.sent.length = 0;
  delete process.env.TEMPLATE_STORE_MAX_PART_BYTES;
  delete process.env.TEMPLATE_STORE_MAX_SUBMISSION_BYTES;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('TemplateStoreSubmissionService exact-byte intake', () => {
  it('replays the retained archive after a lost response without rebuilding and creates one store listing', async () => {
    const f = fixture();
    f.store.request
      .mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValueOnce(response(202, { id: 'store-template-1', status: 'submitted', processingError: null }));

    await f.service.processOne(f.submission.id);
    expect(f.submission.status).toBe('uncertain');
    expect(f.local.removeFile).not.toHaveBeenCalled();
    await f.service.processOne(f.submission.id);

    expect(f.exports.buildBundleForDoc).not.toHaveBeenCalled();
    expect(f.local.readFile).toHaveBeenCalledTimes(2);
    expect(f.store.request).toHaveBeenCalledTimes(2);
    for (const call of f.store.request.mock.calls) {
      expect(call[2].headers['idempotency-key']).toBe('stable-key');
      expect(call[2].headers['content-type']).toBeUndefined();
      expect(call[2].body).toBeInstanceOf(FormData);
      const uploaded = call[2].body.get('file') as File;
      expect(await uploaded.text()).toBe(archive.toString());
    }
    expect(f.submission.storeTemplateId).toBe('store-template-1');
    expect(f.local.removeFile).toHaveBeenCalledWith('archive.pdesign');
  });

  it('uses the recorded bound provider after folder deletion for replay and hard cleanup', async () => {
    const f = fixture({
      mode: 'video',
      renders: [{
        outputId: 'output-1', fileId: 'file-1', status: 'completed', sha256: sha256(renderBytes),
        bytes: renderBytes.length, mime: 'video/mp4', storageProviderId: 'bound-provider', storagePath: 'bound.mp4',
      }],
    });
    f.local.readFile.mockImplementation(async (path: string) => {
      if (path === 'archive.pdesign') return archive;
      const error = new Error('not local') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    });
    f.store.request.mockResolvedValue(response(202, { id: 'store-template-2', status: 'submitted', processingError: null }));
    f.local.removeFile.mockImplementation(async (path: string) => {
      if (path === 'missing-current.mp4') {
        const error = new Error('missing') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
    });

    await f.service.processOne(f.submission.id);
    expect(f.storage.getAdapter).toHaveBeenCalledWith('bound-provider', 'org-1');
    expect(f.bound.readFile).toHaveBeenCalledWith('bound.mp4');
    expect(f.bound.removeFile).toHaveBeenCalledWith('bound.mp4');
    expect(f.files.hardDeleteFileRecord).toHaveBeenCalledWith('org-1', 'file-1');
  });

  it('refuses known source overages before creating an intent or spending video-render work', async () => {
    process.env.TEMPLATE_STORE_MAX_PART_BYTES = '100';
    process.env.TEMPLATE_STORE_MAX_SUBMISSION_BYTES = '200';
    const f = fixture();
    const doc = {
      version: 17,
      mode: 'video',
      largeDocumentPadding: 'x'.repeat(500),
      outputs: [{ id: 'output-1', durationMs: 1000, tracks: [] }],
    };
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Video', doc });
    f.designerDocs.validate.mockReturnValue(doc);
    f.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));

    await expect(f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, {
      designId: 'design-1', name: 'Video', categories: ['coffee'], offers: [{ licenseType: 'non_exclusive', priceCents: 100 }],
      sellerAgreementVersion: 'agreement-1',
    }, 'video', undefined, f.jobsReady)).rejects.toThrow('store submission limit');
    expect(f.repository.createSubmission).not.toHaveBeenCalled();
    expect(f.video.enqueueRender).not.toHaveBeenCalled();
  });

  it('rechecks allowance and reserves each video output before background processing', async () => {
    const f = fixture();
    const doc = {
      version: 17,
      mode: 'video',
      outputs: [
        { id: 'output-1', durationMs: 1000, tracks: [] },
        { id: 'output-2', durationMs: 1000, tracks: [] },
      ],
    };
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Video', doc });
    f.designerDocs.validate.mockReturnValue(doc);
    f.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));
    f.video.enqueueRender
      .mockResolvedValueOnce({ id: 'job-1' })
      .mockResolvedValueOnce({ id: 'job-2' });
    const allowance = vi.fn(async () => undefined);

    await f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, {
      designId: 'design-1', name: 'Video', categories: ['coffee'],
      offers: [{ licenseType: 'non_exclusive', priceCents: 100 }], sellerAgreementVersion: 'agreement-1',
    }, 'video', allowance, f.jobsReady);

    expect(allowance).toHaveBeenCalledTimes(3);
    expect(allowance).toHaveBeenNthCalledWith(1, 2);
    expect(f.video.enqueueRender).toHaveBeenCalledTimes(2);
    expect(f.video.enqueueRender).toHaveBeenNthCalledWith(2, 'org-1', expect.objectContaining({
      outputIndex: 1,
      templateStoreSubmissionId: f.submission.id,
    }), 'user-1');
  });

  it('passes through an unknown additive store status without coercing it', async () => {
    const f = fixture({ storeTemplateId: 'store-template-3', status: 'live' });
    f.store.request.mockResolvedValue(response(200, { id: 'store-template-3', status: 'future_state', processingError: null }));
    const result = await f.service.get({ id: 'org-1' } as any, 'sub-1');
    expect(result.status).toBe('future_state');
  });
});


describe('TemplateStoreSubmissionService organization artifact reservations', () => {
  it('records source and projected render bytes on the active intent', async () => {
    const { f, rows } = createFlowFixture();

    await f.service.create(
      { id: 'org-1' } as any,
      { id: 'user-1' } as any,
      videoSubmissionBody('design-1'),
      'video',
      vi.fn(async () => undefined),
      f.jobsReady
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].reservedBytes).toBeGreaterThan(540);
    expect(f.repository.createSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ reservedBytes: rows[0].reservedBytes })
    );
  });

  it('rejects a second pending submission when reservations exceed the organization allowance', async () => {
    process.env.TEMPLATE_STORE_MAX_SUBMISSION_BYTES = '900';
    const { f, rows } = createFlowFixture();

    await f.service.create(
      { id: 'org-1' } as any,
      { id: 'user-1' } as any,
      videoSubmissionBody('design-1'),
      'video',
      vi.fn(async () => undefined),
      f.jobsReady
    );

    await expect(f.service.create(
      { id: 'org-1' } as any,
      { id: 'user-1' } as any,
      videoSubmissionBody('design-2'),
      'video',
      vi.fn(async () => undefined),
      f.jobsReady
    )).rejects.toThrow('temporary artifact allowance');
    expect(rows).toHaveLength(1);
    expect(f.repository.createSubmission).toHaveBeenCalledTimes(1);
    expect(f.video.enqueueRender).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent cross-design submissions against the same allowance', async () => {
    process.env.TEMPLATE_STORE_MAX_SUBMISSION_BYTES = '900';
    const { f, rows } = createFlowFixture();

    const outcomes = await Promise.allSettled([
      f.service.create(
        { id: 'org-1' } as any,
        { id: 'user-1' } as any,
        videoSubmissionBody('design-1'),
        'video',
        vi.fn(async () => undefined),
        f.jobsReady
      ),
      f.service.create(
        { id: 'org-1' } as any,
        { id: 'user-1' } as any,
        videoSubmissionBody('design-2'),
        'video',
        vi.fn(async () => undefined),
        f.jobsReady
      ),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
    expect(rejected).toBeDefined();
    expect(String((rejected as PromiseRejectedResult).reason?.message)).toContain('temporary artifact allowance');
    expect(rows).toHaveLength(1);
    expect(f.repository.createSubmission).toHaveBeenCalledTimes(1);
  });

  it('counts projected renders for legacy active rows without a recorded reservation', async () => {
    process.env.TEMPLATE_STORE_MAX_SUBMISSION_BYTES = '900';
    const f = fixture();
    f.repository.activeArtifactSubmissions.mockResolvedValue([{
      archiveBytes: 0,
      renders: [{ outputId: 'legacy-output', status: 'pending' }],
      reservedBytes: 0,
      mode: 'video',
      sourceDoc: {
        version: 17,
        mode: 'video',
        outputs: [{ id: 'legacy-output', durationMs: 1000, bitrateKbps: 4, tracks: [] }],
      },
    }]);
    f.designs.getDesign.mockResolvedValue({
      id: 'design-2',
      name: 'Second',
      doc: {
        version: 17,
        mode: 'video',
        outputs: [{ id: 'second-output', durationMs: 1000, bitrateKbps: 4, tracks: [] }],
      },
    });
    f.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));

    await expect(f.service.create(
      { id: 'org-1' } as any,
      { id: 'user-1' } as any,
      videoSubmissionBody('design-2'),
      'video',
      vi.fn(async () => undefined),
      f.jobsReady
    )).rejects.toThrow('temporary artifact allowance');
    expect(f.repository.createSubmission).not.toHaveBeenCalled();
    expect(f.video.enqueueRender).not.toHaveBeenCalled();
  });

  it('keeps the reservation through stalled cleanup and rechecks it when resumed', async () => {
    process.env.TEMPLATE_STORE_MAX_SUBMISSION_BYTES = '900';
    const f = fixture({
      status: 'queued',
      archivePath: null,
      archiveBytes: 0,
      reservedBytes: 600,
      updatedAt: new Date(Date.now() - TEMPLATE_STORE_QUEUED_TIMEOUT_MS - 60_000),
    });
    f.repository.stalledSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);

    await expect(f.service.processPending()).resolves.toEqual({ dispatched: 0 });
    expect(f.submission.status).toBe('failed');
    expect(f.submission.reservedBytes).toBe(600);

    f.repository.activeArtifactSubmissions.mockResolvedValue([{
      archiveBytes: 0,
      renders: [],
      reservedBytes: 600,
      sourceDoc: { version: 17, mode: 'image', outputs: [] },
      mode: 'image',
    }]);
    await expect(f.service.retry({ id: 'org-1' } as any, f.submission.id))
      .rejects.toThrow('temporary artifact allowance');
    expect(f.submission.status).toBe('failed');

    f.repository.activeArtifactSubmissions.mockResolvedValue([]);
    await f.service.retry({ id: 'org-1' } as any, f.submission.id);
    expect(f.submission.status).toBe('queued');
  });
});

describe('TemplateStoreSubmissionService destination binding', () => {
  const imageDoc = { version: 17, mode: 'image', outputs: [{ id: 'output-1', width: 1080, height: 1080, children: [] }] };
  const createBody = {
    designId: 'design-1', name: 'Launch', categories: ['coffee'],
    offers: [{ licenseType: 'non_exclusive', priceCents: 100 }], sellerAgreementVersion: 'agreement-1',
  } as any;

  it('records the creating store origin and seller account on a new submission', async () => {
    const f = fixture();
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc: imageDoc });
    f.designerDocs.validate.mockReturnValue(imageDoc);
    f.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));

    await f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, createBody, 'image', undefined, f.jobsReady);

    expect(f.repository.createSubmission).toHaveBeenCalledWith(expect.objectContaining({
      storeOrigin: 'https://templates.postmill.ai',
      storeAccountId: 'store-account-1',
    }));
  });

  it('records the normalized frontend origin as the submission media origin', async () => {
    const f = fixture();
    vi.stubEnv('FRONTEND_URL', 'https://app.example.com/designer');
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc: imageDoc });
    f.designerDocs.validate.mockReturnValue(imageDoc);
    f.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));

    await f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, createBody, 'image', undefined, f.jobsReady);

    const created = f.repository.createSubmission.mock.calls[0][0] as any;
    expect(JSON.parse(created.metadataJson).mediaOrigin).toBe(
      'https://app.example.com',
    );
  });

  it('records configured aliases and historical upload origins', async () => {
    const f = fixture();
    vi.stubEnv('FRONTEND_URL', 'https://app.example.com/designer');
    vi.stubEnv('MAIN_URL', 'https://alias.example.com/studio');
    f.files.getHistoricalUploadOrigins.mockResolvedValue([
      'https://old.example.com',
      'https://app.example.com',
      'local',
    ]);
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc: imageDoc });
    f.designerDocs.validate.mockReturnValue(imageDoc);
    f.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));

    await f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, createBody, 'image', undefined, f.jobsReady);

    const metadata = JSON.parse(f.repository.createSubmission.mock.calls[0][0].metadataJson);
    expect(metadata.mediaOrigin).toBe('https://app.example.com');
    expect(metadata.mediaOrigins).toEqual([
      'https://alias.example.com',
      'https://app.example.com',
      'https://old.example.com',
    ]);
  });

  it('refuses to upload retained artifacts when the seller account changed', async () => {
    const f = fixture();
    f.repository.findPairing.mockResolvedValue({
      needsRepair: false, storeOrigin: 'https://templates.postmill.ai', storeAccountId: 'store-account-2', scopes: 'profile:read templates:publish',
    });

    await f.service.processOne(f.submission.id);

    expect(f.submission.status).toBe('ready');
    expect(f.submission.errorCode).toBe('destination_mismatch');
    expect(f.local.readFile).not.toHaveBeenCalled();
    expect(f.store.request).not.toHaveBeenCalled();
  });

  it('refuses to upload retained artifacts when the store origin changed', async () => {
    const f = fixture({ storeOrigin: 'https://old-store.example.com' });

    await f.service.processOne(f.submission.id);

    expect(f.submission.status).toBe('ready');
    expect(f.submission.errorCode).toBe('destination_mismatch');
    expect(f.store.request).not.toHaveBeenCalled();
  });

  it('does not infer a destination or upload a legacy submission after a re-pair', async () => {
    const f = fixture({ storeOrigin: null, storeAccountId: null });
    f.repository.findPairing.mockResolvedValue({
      needsRepair: false, storeOrigin: 'https://templates.postmill.ai', storeAccountId: 'store-account-2', scopes: 'profile:read templates:publish',
    });

    await f.service.processOne(f.submission.id);

    expect(f.submission.status).toBe('ready');
    expect(f.submission.errorCode).toBe('destination_mismatch');
    expect(f.local.readFile).not.toHaveBeenCalled();
    expect(f.store.request).not.toHaveBeenCalled();
  });

  it('does not enrich a legacy accepted listing with no recorded destination', async () => {
    const f = fixture({
      storeTemplateId: 'store-1',
      status: 'live',
      storeOrigin: null,
      storeAccountId: null,
    });
    f.repository.findPairing.mockResolvedValue({
      needsRepair: false, storeOrigin: 'https://templates.postmill.ai', storeAccountId: 'store-account-2', scopes: 'profile:read templates:publish',
    });

    const result = await f.service.get({ id: 'org-1' } as any, f.submission.id);

    expect(result.destinationMismatch).toBe(true);
    expect(result.destinationUnbound).toBe(true);
    expect(f.store.request).not.toHaveBeenCalled();
    expect(f.submission.status).toBe('live');
  });

  it('marks legacy unbound active submissions in the API presentation', async () => {
    const f = fixture({ status: 'ready', storeOrigin: null, storeAccountId: null });

    const result = await f.service.get({ id: 'org-1' } as any, f.submission.id);

    expect(result.destinationUnbound).toBe(true);
    expect(result.destinationMismatch).toBeUndefined();
    expect(result.destinationUnboundDuplicateRisk).toBeUndefined();
    expect(f.store.request).not.toHaveBeenCalled();
  });

  it('flags legacy unbound uploads whose store outcome may already exist as duplicate risk', async () => {
    const f = fixture({ status: 'uncertain', storeOrigin: null, storeAccountId: null });

    const result = await f.service.get({ id: 'org-1' } as any, f.submission.id);

    expect(result.destinationUnboundDuplicateRisk).toBe(true);
  });

  it('requires explicit reconciliation before resuming a legacy submission with no destination', async () => {
    const f = fixture({ status: 'uncertain', storeOrigin: null, storeAccountId: null });
    f.repository.findPairing.mockResolvedValue({
      needsRepair: false, storeOrigin: 'https://templates.postmill.ai', storeAccountId: 'store-account-2', scopes: 'profile:read templates:publish',
    });

    await expect(f.service.retry({ id: 'org-1' } as any, f.submission.id)).rejects.toMatchObject({
      response: { error: 'destination_mismatch' },
    });
    expect(f.submission.status).toBe('uncertain');
    expect(f.submission.errorCode).toBe('destination_mismatch');
    expect(f.repository.transitionSubmission).not.toHaveBeenCalled();
    expect(f.store.request).not.toHaveBeenCalled();
  });

  it('replays the stable idempotency key after the same account reconnects', async () => {
    const f = fixture();
    f.store.request
      .mockRejectedValueOnce(new BadRequestException({ error: 'pairing_repair_required' }))
      .mockResolvedValueOnce(response(202, { id: 'store-template-1', status: 'submitted' }));

    await f.service.processOne(f.submission.id);
    expect(f.submission.errorCode).toBe('pairing_repair_required');
    await f.service.processOne(f.submission.id);

    expect(f.store.request.mock.calls.map((call) => call[2].headers['idempotency-key'])).toEqual(['stable-key', 'stable-key']);
    expect(f.store.request.mock.calls.map((call) => call[3])).toEqual([
      { storeOrigin: 'https://templates.postmill.ai', storeAccountId: 'store-account-1' },
      { storeOrigin: 'https://templates.postmill.ai', storeAccountId: 'store-account-1' },
    ]);
  });

  it('does not enrich an accepted submission through a different seller account', async () => {
    const f = fixture({ storeTemplateId: 'store-1', status: 'live' });
    f.repository.findPairing.mockResolvedValue({
      needsRepair: false, storeOrigin: 'https://templates.postmill.ai', storeAccountId: 'store-account-2', scopes: 'profile:read templates:publish',
    });

    const result = await f.service.get({ id: 'org-1' } as any, f.submission.id);

    expect(result.destinationMismatch).toBe(true);
    expect(result.storeOrigin).toBe('https://templates.postmill.ai');
    expect(f.store.request).not.toHaveBeenCalled();
    expect(f.submission.status).toBe('live');
  });

  it('enriches an accepted submission only through its bound seller account', async () => {
    const f = fixture({ storeTemplateId: 'store-1', status: 'live' });
    f.store.request.mockResolvedValue(response(200, { status: 'live', processingError: null }));

    await f.service.get({ id: 'org-1' } as any, f.submission.id);

    expect(f.store.request).toHaveBeenCalledWith(
      'org-1',
      '/templates/store-1',
      {},
      { storeOrigin: 'https://templates.postmill.ai', storeAccountId: 'store-account-1' }
    );
  });

  it('refuses an uncertain-upload resume under a different seller account', async () => {
    const f = fixture({ status: 'uncertain' });
    f.repository.findPairing.mockResolvedValue({
      needsRepair: false, storeOrigin: 'https://templates.postmill.ai', storeAccountId: 'store-account-2', scopes: 'profile:read templates:publish',
    });

    await expect(f.service.retry({ id: 'org-1' } as any, f.submission.id)).rejects.toMatchObject({
      response: { error: 'destination_mismatch' },
    });
    expect(f.submission.status).toBe('uncertain');
    expect(f.submission.errorCode).toBe('destination_mismatch');
    expect(f.repository.transitionSubmission).not.toHaveBeenCalled();
  });

  it('resumes a destination-mismatch submission after the original account reconnects', async () => {
    const f = fixture({ status: 'ready', errorCode: 'destination_mismatch' });

    await f.service.retry({ id: 'org-1' } as any, f.submission.id);

    expect(f.submission.status).toBe('ready');
    expect(f.submission.errorCode).toBeNull();
    expect(f.submission.errorMessage).toBeNull();
    expect(f.repository.transitionSubmission).toHaveBeenCalledWith(
      'org-1', f.submission.id, ['ready'],
      { nextAttemptAt: null, errorCode: null, errorMessage: null }
    );
  });

  it('does not spend video-export work on a different seller account', async () => {
    const f = fixture({ status: 'awaiting_credits', mode: 'video' });
    f.repository.findPairing.mockResolvedValue({
      needsRepair: false, storeOrigin: 'https://templates.postmill.ai', storeAccountId: 'store-account-2', scopes: 'profile:read templates:publish',
    });
    const allowance = vi.fn(async () => undefined);

    await expect(f.service.retry({ id: 'org-1' } as any, f.submission.id, allowance)).rejects.toMatchObject({
      response: { error: 'destination_mismatch' },
    });
    expect(allowance).not.toHaveBeenCalled();
    expect(f.video.enqueueRender).not.toHaveBeenCalled();
  });

  it.each([
    ['legacy unbound destination', { storeOrigin: null, storeAccountId: null }],
    ['mismatched bound destination', { storeAccountId: 'store-account-2' }],
  ])('refuses a failed handler_unavailable resume with a %s before queueing or reserving renders', async (_label, destination) => {
    const sourceDoc = {
      version: 17,
      mode: 'video',
      outputs: [{ id: 'output-1', durationMs: 1000, tracks: [] }],
    };
    const f = fixture({
      mode: 'video',
      status: 'failed',
      errorCode: 'handler_unavailable',
      errorMessage: 'The submission never started processing.',
      archivePath: null,
      sourceDoc,
      renders: [{ outputId: 'output-1', status: 'pending' }],
      ...destination,
    });
    f.video.enqueueRender.mockResolvedValue({ id: 'job-new' });
    const allowance = vi.fn(async () => undefined);

    await expect(f.service.retry({ id: 'org-1' } as any, f.submission.id, allowance)).rejects.toMatchObject({
      response: { error: 'destination_mismatch' },
    });

    expect(f.submission.status).toBe('failed');
    expect(f.submission.errorCode).toBe('destination_mismatch');
    expect(f.repository.transitionSubmission).not.toHaveBeenCalled();
    expect(f.repository.activeArtifactSubmissions).not.toHaveBeenCalled();
    expect(allowance).not.toHaveBeenCalled();
    expect(f.video.enqueueRender).not.toHaveBeenCalled();
    expect(f.exports.buildBundleForDoc).not.toHaveBeenCalled();
    expect(f.store.request).not.toHaveBeenCalled();
    expect(inngestState.sent).toEqual([]);
  });

  it('resumes a failed handler_unavailable submission after its destination reconnects', async () => {
    inngestState.enabled = true;
    const f = fixture({
      status: 'failed',
      errorCode: 'destination_mismatch',
      errorMessage: 'The submission belongs to another store account.',
      archivePath: null,
    });

    await f.service.retry({ id: 'org-1' } as any, f.submission.id);

    expect(f.submission.status).toBe('queued');
    expect(f.submission.errorCode).toBeNull();
    expect(f.submission.errorMessage).toBeNull();
    expect(inngestState.sent).toHaveLength(1);
  });
});

describe('TemplateStoreSubmissionService reviewed recovery', () => {
  it.each([429, 502, 503])('keeps artifacts and replays after HTTP %s without extending expiry', async (status) => {
    const f = fixture();
    const expiry = f.submission.expiresAt;
    f.store.request.mockResolvedValue(response(status, { error: 'temporary' }));

    await f.service.processOne(f.submission.id);
    expect(f.submission.status).toBe('uncertain');
    expect(f.submission.expiresAt).toBe(expiry);
    expect(f.local.removeFile).not.toHaveBeenCalled();

    await f.service.processOne(f.submission.id);
    expect(f.submission.expiresAt).toBe(expiry);
    expect(f.store.request).toHaveBeenCalledTimes(2);
  });

  it('retains artifacts through pairing repair and replays the same key after reconnection', async () => {
    const f = fixture();
    f.store.request
      .mockRejectedValueOnce(new BadRequestException({ error: 'pairing_repair_required' }))
      .mockResolvedValueOnce(response(202, { id: 'store-template-recovered', status: 'submitted' }));

    await f.service.processOne(f.submission.id);
    expect(f.submission.status).toBe('ready');
    expect(f.submission.errorCode).toBe('pairing_repair_required');
    expect(f.local.removeFile).not.toHaveBeenCalled();

    await f.service.processOne(f.submission.id);
    expect(f.store.request.mock.calls.map((call) => call[2].headers['idempotency-key'])).toEqual(['stable-key', 'stable-key']);
    expect(f.submission.storeTemplateId).toBe('store-template-recovered');
  });

  it('keeps a generic store validation 400 recoverable with its frozen files', async () => {
    const f = fixture();
    f.store.request.mockResolvedValue(response(400, {
      error: 'Bad Request',
      message: 'property mediaOrigin should not exist',
    }));

    await f.service.processOne(f.submission.id);

    expect(f.submission.status).toBe('needs_reconciliation');
    expect(f.submission.errorCode).toBe('store_validation_unknown');
    expect(f.submission.archivePath).toBe('archive.pdesign');
    expect(f.submission.renders).toEqual([]);
    expect(f.local.removeFile).not.toHaveBeenCalled();
    expect(f.files.hardDeleteFileRecord).not.toHaveBeenCalled();
  });

  it('keeps the documented unsupported_field envelope recoverable', async () => {
    const f = fixture();
    f.store.request.mockResolvedValue(response(400, {
      error: 'unsupported_field',
      error_description: 'mediaOrigin: property mediaOrigin should not exist',
    }));

    await f.service.processOne(f.submission.id);

    expect(f.submission.status).toBe('needs_reconciliation');
    expect(f.submission.errorCode).toBe('store_validation_unknown');
    expect(f.submission.archivePath).toBe('archive.pdesign');
    expect(f.local.removeFile).not.toHaveBeenCalled();
  });

  it('resumes a parked unsupported-field submission with the same frozen files', async () => {
    inngestState.enabled = true;
    const f = fixture({
      status: 'needs_reconciliation',
      errorCode: 'store_validation_unknown',
      errorMessage: 'property mediaOrigin should not exist',
      expiresAt: new Date(Date.now() - 1000),
    });

    await f.service.retry({ id: 'org-1' } as any, f.submission.id);

    expect(f.submission.status).toBe('ready');
    expect(f.submission.errorCode).toBeNull();
    expect(f.submission.archivePath).toBe('archive.pdesign');
    expect(f.submission.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(inngestState.sent).toHaveLength(1);
  });

  it('cancels a parked unsupported-field submission and releases its files', async () => {
    const f = fixture({
      status: 'needs_reconciliation',
      errorCode: 'store_validation_unknown',
    });

    await f.service.cancel({ id: 'org-1' } as any, f.submission.id);

    expect(f.submission.status).toBe('cancelled');
    expect(f.local.removeFile).toHaveBeenCalledWith('archive.pdesign');
  });

  it('expires a parked unsupported-field submission and releases its files', async () => {
    const f = fixture({
      status: 'needs_reconciliation',
      errorCode: 'store_validation_unknown',
      expiresAt: new Date(Date.now() - 1000),
    });
    f.repository.expiredSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);

    await f.service.processPending();

    expect(f.submission.status).toBe('failed');
    expect(f.submission.errorCode).toBe('store_validation_expired');
    expect(f.submission.errorMessage).toContain('Its files have now been released');
    expect(f.local.removeFile).toHaveBeenCalledWith('archive.pdesign');
    expect(f.notifications.notify).toHaveBeenCalledOnce();
    const message = f.notifications.notify.mock.calls[0][0].message;
    expect(message).toContain(`${TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image} days (${TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video} days for video submissions)`);
    expect(message).toContain('Start a new submission once they are compatible');
    expect(message).not.toMatch(/duplicate|selling dashboard|safe outcome/i);
  });

  it('fails other generic validation 400s with the actionable store message', async () => {
    const f = fixture();
    f.store.request.mockResolvedValue(response(400, {
      error: 'Bad Request',
      message: 'description must be shorter than or equal to 2000 characters',
    }));

    await f.service.processOne(f.submission.id);

    expect(f.submission.status).toBe('failed');
    expect(f.submission.errorCode).toBe('store_validation_refused');
    expect(f.submission.errorMessage).toContain('2000 characters');
  });

  it('keeps a documented store refusal terminal', async () => {
    const f = fixture();
    f.store.request.mockResolvedValue(response(400, {
      error: 'doc_unreadable',
      error_description: 'The design document is unreadable',
    }));

    await f.service.processOne(f.submission.id);

    expect(f.submission.status).toBe('failed');
    expect(f.submission.errorCode).toBe('doc_unreadable');
    expect(f.local.removeFile).toHaveBeenCalledWith('archive.pdesign');
  });

  it('stops at the upload attempt limit and expires a stale ready intent', async () => {
    const limited = fixture({ attempts: 8 });
    await limited.service.processOne(limited.submission.id);
    expect(limited.submission.status).toBe('needs_reconciliation');
    expect(limited.store.request).not.toHaveBeenCalled();
    expect(limited.local.removeFile).toHaveBeenCalledWith('archive.pdesign');

    const expired = fixture();
    expired.repository.expiredSubmissions.mockResolvedValue([expired.submission]);
    expired.repository.pendingSubmissions.mockResolvedValue([]);
    await expired.service.processPending();
    expect(expired.submission.status).toBe('needs_reconciliation');
    expect(expired.local.removeFile).toHaveBeenCalledWith('archive.pdesign');
  });

  it('makes a failed render terminal and never reports it as an allowance problem', async () => {
    const f = fixture({
      mode: 'video', status: 'rendering',
      renders: [{ outputId: 'output-1', jobId: 'job-1', status: 'rendering' }],
    });
    f.video.getJob.mockResolvedValue({ status: 'failed', error: 'renderer failed' });

    await f.service.processOne(f.submission.id);
    expect(f.submission.status).toBe('failed');
    expect(f.submission.errorCode).not.toBe('video_export_allowance');
  });

  it('cleans a render that completes after cancellation', async () => {
    const f = fixture({
      mode: 'video', status: 'rendering',
      renders: [{ outputId: 'output-1', jobId: 'job-1', status: 'rendering' }],
    });
    f.files.getSubmissionFileByJob
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'file-1', folderId: null, path: 'current.mp4', metadata: { internal: 'design-submission' } });
    f.video.getJob.mockResolvedValue({ id: 'job-1', status: 'processing' });

    await f.service.cancel({ id: 'org-1' } as any, f.submission.id);
    expect(f.submission.status).toBe('cancelled');
    expect(f.submission.errorCode).toBe('cleanup_pending');
    expect(f.files.hardDeleteFileRecord).not.toHaveBeenCalled();

    f.repository.cleanupPendingSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);
    await f.service.processPending();
    expect(f.local.removeFile).toHaveBeenCalledWith('missing-current.mp4');
    expect(f.files.hardDeleteFileRecord).toHaveBeenCalledWith('org-1', 'file-1');
  });

  it('treats storage outages as retryable and never hard-deletes the File row', async () => {
    const f = fixture({
      mode: 'video',
      renders: [{ outputId: 'output-1', fileId: 'file-1', status: 'completed', sha256: sha256(renderBytes), bytes: renderBytes.length, storageProviderId: 'bound-provider', storagePath: 'bound.mp4' }],
    });
    f.local.readFile.mockImplementation(async (path: string) => {
      if (path === 'archive.pdesign') return archive;
      throw new Error('read ECONNRESET');
    });
    f.bound.readFile.mockRejectedValue(new Error('503 SlowDown'));

    await f.service.processOne(f.submission.id);
    expect(f.submission.status).toBe('uncertain');
    expect(f.store.request).not.toHaveBeenCalled();
    expect(f.files.hardDeleteFileRecord).not.toHaveBeenCalled();
  });

  it('keeps a cancelled row retryable when storage cleanup fails', async () => {
    const f = fixture({
      mode: 'video',
      renders: [{ outputId: 'output-1', fileId: 'file-1', status: 'completed', storageProviderId: 'bound-provider', storagePath: 'bound.mp4' }],
    });
    f.local.removeFile.mockImplementation(async (path: string) => {
      if (path !== 'archive.pdesign') throw new Error('read ECONNRESET');
    });
    f.bound.removeFile.mockRejectedValue(new Error('503 SlowDown'));

    await f.service.cancel({ id: 'org-1' } as any, f.submission.id);
    expect(f.submission.status).toBe('cancelled');
    expect(f.submission.errorCode).toBe('cleanup_pending');
    expect(f.files.hardDeleteFileRecord).not.toHaveBeenCalled();
  });

  it('keeps the File row when cleanup hits an unknown 404 such as a missing bucket', async () => {
    const f = fixture({
      mode: 'video',
      archivePath: null,
      renders: [{ outputId: 'output-1', fileId: 'file-1', status: 'completed', sha256: sha256(renderBytes), bytes: renderBytes.length, storageProviderId: 'bound-provider', storagePath: 'bound.mp4' }],
    });
    f.bound.removeFile.mockRejectedValue(
      Object.assign(new Error('Bucket not found'), { code: 'NoSuchBucket', statusCode: 404 })
    );

    await f.service.cancel({ id: 'org-1' } as any, f.submission.id);

    expect(f.submission.status).toBe('cancelled');
    expect(f.submission.errorCode).toBe('cleanup_pending');
    expect(f.files.hardDeleteFileRecord).not.toHaveBeenCalled();
    expect(f.submission.renders[0].status).toBe('completed');
  });

  it('drops the File row when the provider confirms the render object is already gone', async () => {
    const f = fixture({
      mode: 'video',
      archivePath: null,
      renders: [{ outputId: 'output-1', fileId: 'file-1', status: 'completed', sha256: sha256(renderBytes), bytes: renderBytes.length, storageProviderId: 'bound-provider', storagePath: 'bound.mp4' }],
    });
    f.bound.removeFile.mockRejectedValue(Object.assign(new Error('missing key'), { code: 'NoSuchKey' }));

    await f.service.cancel({ id: 'org-1' } as any, f.submission.id);

    expect(f.submission.errorCode).toBeNull();
    expect(f.files.hardDeleteFileRecord).toHaveBeenCalledWith('org-1', 'file-1');
    expect(f.submission.renders[0]).toMatchObject({
      outputId: 'output-1',
      status: 'deleted',
    });
    expect(f.submission.renders[0].storagePath).toBeUndefined();
    expect(f.submission.renders[0].storageProviderId).toBeUndefined();
  });

  it('refuses cancellation while upload is in flight', async () => {
    const f = fixture({ status: 'uploading' });
    await expect(f.service.cancel({ id: 'org-1' } as any, f.submission.id)).rejects.toThrow('in flight');
    expect(f.repository.transitionSubmission).not.toHaveBeenCalled();
  });

  it.each(['uploading', 'uncertain'])('allows cancelling a legacy unbound %s submission for reconciliation', async (status) => {
    const f = fixture({ status, storeOrigin: null, storeAccountId: null });

    await expect(f.service.cancel({ id: 'org-1' } as any, f.submission.id)).resolves.toEqual({ cancelled: true });
    expect(f.submission.status).toBe('cancelled');
    expect(f.submission.errorCode).toBe('upload_outcome_unknown');
    const presented = await f.service.get({ id: 'org-1' } as any, f.submission.id);
    expect(presented.destinationUnbound).toBe(true);
    expect(presented.destinationUnboundDuplicateRisk).toBe(true);
  });

  it('keeps duplicate-risk state when a cancelled legacy upload still needs cleanup', async () => {
    const f = fixture({
      status: 'uncertain',
      storeOrigin: null,
      storeAccountId: null,
      mode: 'video',
      archivePath: null,
      renders: [{ outputId: 'output-1', jobId: 'job-old', status: 'rendering' }],
    });
    f.video.getJob.mockResolvedValue({ id: 'job-old', status: 'processing' });

    await f.service.cancel({ id: 'org-1' } as any, f.submission.id);

    expect(f.submission.status).toBe('cancelled');
    expect(f.submission.errorCode).toBe('cleanup_pending');
    expect(f.submission.cleanupErrorCode).toBe('upload_outcome_unknown');
    const presented = await f.service.get({ id: 'org-1' } as any, f.submission.id);
    expect(presented.destinationUnboundDuplicateRisk).toBe(true);
  });

  it('does not mark a cancelled legacy submission that never uploaded as duplicate risk', async () => {
    const f = fixture({ status: 'ready', storeOrigin: null, storeAccountId: null });

    await f.service.cancel({ id: 'org-1' } as any, f.submission.id);

    expect(f.submission.status).toBe('cancelled');
    expect(f.submission.errorCode).toBeNull();
    const presented = await f.service.get({ id: 'org-1' } as any, f.submission.id);
    expect(presented.destinationUnboundDuplicateRisk).toBeUndefined();
  });

  it('still refuses to cancel an accepted legacy submission locally', async () => {
    const f = fixture({ status: 'live', storeTemplateId: 'store-1', storeOrigin: null, storeAccountId: null });

    await expect(f.service.cancel({ id: 'org-1' } as any, f.submission.id)).rejects.toThrow('cannot be cancelled locally');
    expect(f.submission.status).toBe('live');
  });

  it('returns an unfinished intent for the same design', async () => {
    const f = fixture();
    f.repository.activeSubmissionForDesign.mockResolvedValue(f.submission);
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc: { version: 17, mode: 'image', outputs: [] } });
    const result = await f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, {
      designId: 'design-1', name: 'Launch', categories: ['coffee'], offers: [{ licenseType: 'non_exclusive', priceCents: 100 }], sellerAgreementVersion: 'agreement-1',
    } as any, 'image');
    expect(result.id).toBe('sub-1');
    expect(f.repository.createSubmission).not.toHaveBeenCalled();
  });

  it('caches listing enrichment across unchanged live reads', async () => {
    const f = fixture({ status: 'live', storeTemplateId: 'store-1', listingEnrichedAt: null, listingJson: null });
    f.store.request.mockImplementation(async (_org, path) => path.includes('?page=')
      ? response(200, { items: [{ id: 'store-1', status: 'live' }], hasMore: false })
      : response(200, { status: 'live', processingError: null }));

    await f.service.get({ id: 'org-1' } as any, f.submission.id);
    await f.service.get({ id: 'org-1' } as any, f.submission.id);
    expect(f.store.request).toHaveBeenCalledTimes(3);
  });
});


describe('TemplateStoreSubmissionService enqueue classification', () => {
  it('does not label an unrelated enqueue failure as an allowance problem', async () => {
    const f = fixture();
    const doc = { version: 17, mode: 'video', outputs: [{ id: 'output-1', durationMs: 1000, bitrateKbps: 100 }] };
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Video', doc });
    f.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));
    f.video.enqueueRender.mockRejectedValue(new Error('renderer queue unavailable'));

    await f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, {
      designId: 'design-1', name: 'Video', categories: ['coffee'], offers: [{ licenseType: 'non_exclusive', priceCents: 100 }], sellerAgreementVersion: 'agreement-1',
    } as any, 'video', vi.fn().mockResolvedValue(undefined), f.jobsReady);

    expect(f.submission.status).toBe('failed');
    expect(f.submission.errorCode).toBe('render_enqueue_failed');
  });

  it('treats a concurrent quota rejection as a resumable allowance shortfall', async () => {
    const f = fixture();
    const doc = { version: 17, mode: 'video', outputs: [{ id: 'output-1', durationMs: 1000, bitrateKbps: 100 }] };
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Video', doc });
    f.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));
    f.video.enqueueRender.mockRejectedValue(new QuotaExceededException('video_exports'));

    await f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, {
      designId: 'design-1', name: 'Video', categories: ['coffee'], offers: [{ licenseType: 'non_exclusive', priceCents: 100 }], sellerAgreementVersion: 'agreement-1',
    } as any, 'video', vi.fn().mockResolvedValue(undefined), f.jobsReady);

    expect(f.submission.status).toBe('awaiting_credits');
    expect(f.submission.errorCode).toBe('video_export_allowance');
  });
});


describe('TemplateStoreSubmissionService reviewer regressions', () => {
  it('removes render bytes from the recorded provider even when the current adapter reports success', async () => {
    const f = fixture({
      mode: 'video', status: 'ready',
      renders: [{
        outputId: 'output-1', fileId: 'file-1', status: 'completed', sha256: sha256(renderBytes),
        bytes: renderBytes.length, mime: 'video/mp4', storageProviderId: 'bound-provider', storagePath: 'bound.mp4',
      }],
    });

    await f.service.cancel({ id: 'org-1' } as any, f.submission.id);
    expect(f.local.removeFile).toHaveBeenCalledWith('missing-current.mp4');
    expect(f.bound.removeFile).toHaveBeenCalledWith('bound.mp4');
    expect(f.files.hardDeleteFileRecord).toHaveBeenCalledWith('org-1', 'file-1');
  });

  it('falls back to the recorded platform render path when its live File row moved to BYO storage', async () => {
    const f = fixture({
      mode: 'video',
      renders: [{
        outputId: 'output-1', fileId: 'file-1', status: 'completed', sha256: sha256(renderBytes),
        bytes: renderBytes.length, mime: 'video/mp4', storageProviderId: null, storagePath: 'platform/render.mp4',
      }],
    });
    f.files.getFileById.mockResolvedValue({
      id: 'file-1', folderId: null, path: 'byo/current.mp4', fileSize: renderBytes.length,
      metadata: { internal: 'design-submission', storageProviderId: 'bound-provider' },
    });
    f.storage.resolveAdapterForFile.mockResolvedValue({ adapter: f.bound, configId: 'bound-provider' });
    f.storage.getBaseAdapterForOrg.mockResolvedValue(f.local);
    f.bound.readFile.mockRejectedValue(Object.assign(new Error('missing key'), { code: 'NoSuchKey' }));
    f.local.readFile.mockImplementation(async (path: string) =>
      path === 'platform/render.mp4' ? renderBytes : archive
    );
    f.store.request.mockResolvedValue(response(202, { id: 'store-template-2', status: 'submitted', processingError: null }));

    await f.service.processOne(f.submission.id);

    expect(f.storage.getBaseAdapterForOrg).toHaveBeenCalledWith('org-1');
    expect(f.local.readFile).toHaveBeenCalledWith('platform/render.mp4');
    expect(f.submission.status).not.toBe('failed');
  });

  it('removes the recorded platform render path after its live File row moved to BYO storage', async () => {
    const f = fixture({
      mode: 'video', status: 'ready', archivePath: null,
      renders: [{
        outputId: 'output-1', fileId: 'file-1', status: 'completed', sha256: sha256(renderBytes),
        bytes: renderBytes.length, mime: 'video/mp4', storageProviderId: null, storagePath: 'platform/render.mp4',
      }],
    });
    f.files.getFileById.mockResolvedValue({
      id: 'file-1', folderId: null, path: 'byo/current.mp4', fileSize: renderBytes.length,
      metadata: { internal: 'design-submission', storageProviderId: 'bound-provider' },
    });
    f.storage.resolveAdapterForFile.mockResolvedValue({ adapter: f.bound, configId: 'bound-provider' });
    f.storage.getBaseAdapterForOrg.mockResolvedValue(f.local);

    await f.service.cancel({ id: 'org-1' } as any, f.submission.id);

    expect(f.storage.getBaseAdapterForOrg).toHaveBeenCalledWith('org-1');
    expect(f.bound.removeFile).toHaveBeenCalledWith('byo/current.mp4');
    expect(f.local.removeFile).toHaveBeenCalledWith('platform/render.mp4');
    expect(f.files.hardDeleteFileRecord).toHaveBeenCalledWith('org-1', 'file-1');
  });

  it('deduplicates by configuration id when same-type providers use the same path', async () => {
    const f = fixture({
      mode: 'video', status: 'ready', archivePath: null,
      renders: [{
        outputId: 'output-1', fileId: 'file-1', status: 'completed', sha256: sha256(renderBytes),
        bytes: renderBytes.length, mime: 'video/mp4', storageProviderId: 'bound-provider', storagePath: 'shared.mp4',
      }],
    });
    f.local.type = 'S3';
    f.files.getFileById.mockResolvedValue({
      id: 'file-1', folderId: 'folder-current', path: 'shared.mp4', fileSize: renderBytes.length,
      metadata: { internal: 'design-submission', storageProviderId: 'bound-provider' },
    });
    f.storage.resolveAdapterForFile.mockResolvedValue({ adapter: f.local, configId: 'current-provider' });

    await f.service.cancel({ id: 'org-1' } as any, f.submission.id);
    expect(f.local.removeFile).toHaveBeenCalledWith('shared.mp4');
    expect(f.bound.removeFile).toHaveBeenCalledWith('shared.mp4');
    expect(f.storage.getAdapter).toHaveBeenCalledWith('bound-provider', 'org-1');
    expect(f.files.hardDeleteFileRecord).toHaveBeenCalledWith('org-1', 'file-1');
  });

  it.each(['failed', null])('finishes cleanup when a late render job is %s', async (jobStatus) => {
    const f = fixture({
      mode: 'video', status: 'rendering', archivePath: null,
      renders: [{ outputId: 'output-1', jobId: 'job-1', status: 'rendering' }],
    });
    f.video.getJob.mockResolvedValue(jobStatus === null ? null : { id: 'job-1', status: jobStatus });

    await f.service.cancel({ id: 'org-1' } as any, f.submission.id);
    expect(f.submission.status).toBe('cancelled');
    expect(f.submission.errorCode).toBeNull();
    expect(f.submission.renders[0].status).toBe('deleted');
  });

  it('does not revive an intent that expired while its upload was in flight', async () => {
    const f = fixture();
    f.store.request.mockImplementation(async () => {
      await f.repository.transitionSubmission('org-1', 'sub-1', ['uploading'], {
        status: 'needs_reconciliation', errorCode: 'submission_expired', nextAttemptAt: null,
      });
      return response(503, {});
    });

    await f.service.processOne(f.submission.id);
    expect(f.submission.status).toBe('needs_reconciliation');
    expect(f.submission.errorCode).toBe('submission_expired');
  });

  it('creates one intent for two concurrent submits of one design', async () => {
    const f = fixture();
    const created: any[] = [];
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc: { version: 17, mode: 'image', outputs: [] } });
    f.repository.activeSubmissionForDesign.mockImplementation(async () => created[0] || null);
    f.repository.createSubmission.mockImplementation(async (data: any) => {
      const row = { ...f.submission, ...data, id: `sub-${created.length + 1}`, status: 'queued' };
      created.push(row);
      return row;
    });
    f.repository.findSubmission.mockImplementation(async (_org: string, id: string) => created.find((row) => row.id === id));
    f.store.request.mockImplementation(async () => {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      return response(200, { sellerAgreement: { version: 'agreement-1' } });
    });
    const body = {
      designId: 'design-1', name: 'Launch', categories: ['coffee'],
      offers: [{ licenseType: 'non_exclusive', priceCents: 100 }], sellerAgreementVersion: 'agreement-1',
    } as any;

    const [first, second] = await Promise.all([
      f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, body, 'image', undefined, f.jobsReady),
      f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, body, 'image', undefined, f.jobsReady),
    ]);
    expect(created).toHaveLength(1);
    expect(second.id).toBe(first.id);
  });

  it('returns 409 when the creation-lock winner does not insert within the bounded wait', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      lockState.held.set('template-store:create:org-1:design-1', 'another-owner');
      f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc: { version: 17, mode: 'image', outputs: [] } });
      const pending = f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, {
        designId: 'design-1', name: 'Launch', categories: ['coffee'],
        offers: [{ licenseType: 'non_exclusive', priceCents: 100 }], sellerAgreementVersion: 'agreement-1',
      } as any, 'image', undefined, f.jobsReady);
      const assertion = expect(pending).rejects.toThrow('already being created');
      await vi.advanceTimersByTimeAsync(5000);
      await assertion;
      expect(f.repository.activeSubmissionForDesign).toHaveBeenCalledTimes(20);
      expect(f.repository.createSubmission).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not revive an ended intent through a manual uncertain-upload retry', async () => {
    const f = fixture({ status: 'uncertain' });
    f.repository.transitionSubmission.mockImplementationOnce(async () => {
      f.submission.status = 'needs_reconciliation';
      return { count: 0 };
    });

    await expect(f.service.retry({ id: 'org-1' } as any, f.submission.id)).rejects.toThrow('no longer be retried');
    expect(f.submission.status).toBe('needs_reconciliation');
  });

  it('rejects an insufficient whole-batch video allowance before intent or render creation', async () => {
    const f = fixture();
    const doc = {
      version: 17,
      mode: 'video',
      outputs: [
        { id: 'output-1', durationMs: 1000, tracks: [] },
        { id: 'output-2', durationMs: 1000, tracks: [] },
      ],
    };
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Video', doc });
    f.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));
    const allowance = vi.fn().mockRejectedValue(new BadRequestException('Video-export allowance exhausted'));

    await expect(f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, {
      designId: 'design-1', name: 'Video', categories: ['coffee'],
      offers: [{ licenseType: 'non_exclusive', priceCents: 100 }], sellerAgreementVersion: 'agreement-1',
    } as any, 'video', allowance, f.jobsReady)).rejects.toThrow('Video-export allowance exhausted');
    expect(allowance).toHaveBeenCalledOnce();
    expect(allowance).toHaveBeenCalledWith(2);
    expect(f.repository.createSubmission).not.toHaveBeenCalled();
    expect(f.video.enqueueRender).not.toHaveBeenCalled();
  });

  it('repeats job and asset checks before creating an intent', async () => {
    const jobsDown = fixture();
    jobsDown.jobsReady.mockRejectedValue(new Error('Inngest is not ready'));
    jobsDown.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc: { version: 17, mode: 'image', outputs: [] } });
    const body = {
      designId: 'design-1', name: 'Launch', categories: ['coffee'],
      offers: [{ licenseType: 'non_exclusive', priceCents: 100 }], sellerAgreementVersion: 'agreement-1',
    } as any;
    await expect(jobsDown.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, body, 'image', undefined, jobsDown.jobsReady)).rejects.toThrow('Inngest is not ready');
    expect(jobsDown.repository.createSubmission).not.toHaveBeenCalled();
    expect(jobsDown.store.request).not.toHaveBeenCalled();

    const missing = fixture();
    const doc = {
      version: 17,
      mode: 'image',
      outputs: [{ id: 'output-1', width: 1080, height: 1080, children: [{ fileId: 'missing-asset' }] }],
    };
    missing.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc });
    missing.files.getFileById.mockResolvedValue(null);
    missing.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));
    await expect(missing.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, body, 'image', undefined, missing.jobsReady)).rejects.toThrow(BadRequestException);
    expect(missing.repository.createSubmission).not.toHaveBeenCalled();
  });
});

describe('TemplateStoreSubmissionService cancellation interleavings', () => {
  const videoDoc = {
    version: 17,
    mode: 'video',
    outputs: [{ id: 'output-1', durationMs: 1000, tracks: [] }],
  };

  it('records and cleans a render job enqueued concurrently with cancellation instead of reviving the intent', async () => {
    inngestState.enabled = true;
    const f = fixture();
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Video', doc: videoDoc });
    f.designerDocs.validate.mockReturnValue(videoDoc);
    f.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));
    f.repository.createSubmission.mockImplementation(async (data: any) =>
      Object.assign(f.submission, { ...data, status: 'queued' }));
    f.video.enqueueRender.mockImplementation(async () => {
      // The cancel lands after the render job was enqueued but before the reservation write.
      f.submission.status = 'cancelled';
      return { id: 'job-late' };
    });
    f.files.getSubmissionFileByJob.mockResolvedValue({
      id: 'file-1', folderId: null, path: 'missing-current.mp4',
      metadata: { internal: 'design-submission', storageProviderId: 'bound-provider' },
    });

    const result = await f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, {
      designId: 'design-1', name: 'Video', categories: ['coffee'],
      offers: [{ licenseType: 'non_exclusive', priceCents: 100 }], sellerAgreementVersion: 'agreement-1',
    } as any, 'video', vi.fn(async () => undefined), f.jobsReady);

    expect(result.status).toBe('cancelled');
    expect(f.submission.status).toBe('cancelled');
    expect(f.submission.renders[0]).toMatchObject({ outputId: 'output-1', jobId: 'job-late', status: 'deleted' });
    expect(f.files.hardDeleteFileRecord).toHaveBeenCalledWith('org-1', 'file-1');
    expect(f.repository.updateSubmission.mock.calls.every(
      ([, , data]: any[]) => !('status' in data) || data.status === 'cancelled'
    )).toBe(true);
    expect(inngestState.sent).toEqual([]);
  });

  it('stops a retry whose reservation loses the race with cancellation and keeps the late job cleanup-pending', async () => {
    inngestState.enabled = true;
    const f = fixture({
      mode: 'video',
      status: 'awaiting_credits',
      archivePath: null,
      sourceDoc: videoDoc,
      renders: [{ outputId: 'output-1', status: 'pending' }],
    });
    f.video.enqueueRender.mockImplementation(async () => {
      // The cancel lands while the retry is re-reserving the missing render.
      f.submission.status = 'cancelled';
      return { id: 'job-late' };
    });
    f.video.getJob.mockResolvedValue({ id: 'job-late', status: 'processing' });

    await expect(
      f.service.retry({ id: 'org-1' } as any, f.submission.id, vi.fn(async () => undefined))
    ).rejects.toThrow('no longer be retried');
    expect(f.submission.status).toBe('cancelled');
    expect(f.submission.renders[0]).toMatchObject({ outputId: 'output-1', jobId: 'job-late' });
    expect(f.submission.errorCode).toBe('cleanup_pending');
    expect(inngestState.sent).toEqual([]);
  });

  it('does not move a cancelled intent back to awaiting credits during reconciliation', async () => {
    const f = fixture({
      mode: 'video', status: 'rendering', archivePath: null,
      renders: [{ outputId: 'output-1', status: 'pending' }],
    });
    const transition = f.repository.transitionSubmission.getMockImplementation()!;
    f.repository.transitionSubmission.mockImplementation(async (org: string, id: string, expected: string[], data: any) => {
      // The cancel lands before the reconciliation write.
      f.submission.status = 'cancelled';
      return transition(org, id, expected, data);
    });

    await f.service.processOne(f.submission.id);
    expect(f.submission.status).toBe('cancelled');
    expect(f.submission.errorCode).not.toBe('video_export_allowance');
  });

  it('stops reconciling without packaging when cancellation lands during a completion write', async () => {
    const f = fixture({
      mode: 'video', status: 'rendering', archivePath: null,
      renders: [{ outputId: 'output-1', jobId: 'job-1', status: 'rendering' }],
    });
    f.video.getJob.mockResolvedValue({ id: 'job-1', status: 'completed' });
    f.files.getSubmissionFileByJob.mockResolvedValue({
      id: 'file-1', folderId: null, path: 'render.mp4', metadata: { internal: 'design-submission' },
    });
    f.files.getFileById.mockResolvedValue({
      id: 'file-1', folderId: null, path: 'render.mp4', fileSize: renderBytes.length,
      metadata: { internal: 'design-submission' },
    });
    const transition = f.repository.transitionSubmission.getMockImplementation()!;
    f.repository.transitionSubmission.mockImplementation(async (org: string, id: string, expected: string[], data: any) => {
      // The cancel lands before the completed-render write.
      f.submission.status = 'cancelled';
      return transition(org, id, expected, data);
    });

    await f.service.processOne(f.submission.id);
    expect(f.submission.status).toBe('cancelled');
    expect(f.submission.renders[0].status).toBe('rendering');
    expect(f.exports.buildBundleForDoc).not.toHaveBeenCalled();
  });

  it('advances a queued image submission through packaging and upload to pending review', async () => {
    const f = fixture({ status: 'queued', archivePath: null, archiveSha256: null, archiveBytes: 0 });
    f.store.request.mockResolvedValue(response(202, {
      id: 'store-template-1',
      status: 'pending_review',
      processingError: null,
    }));

    await f.service.processOne(f.submission.id);
    expect(f.submission.status).toBe('ready');
    expect(f.exports.buildBundleForDoc).toHaveBeenCalledOnce();

    await f.service.processOne(f.submission.id);
    expect(f.submission.status).toBe('pending_review');
    expect(f.submission.storeTemplateId).toBe('store-template-1');
    expect(f.store.request).toHaveBeenCalledWith(
      'org-1',
      '/templates',
      expect.objectContaining({
        method: 'POST',
        headers: { 'idempotency-key': 'stable-key' },
      }),
      { storeOrigin: 'https://templates.postmill.ai', storeAccountId: 'store-account-1' },
    );
  });

  it('redispatches a recovered queued intent and stops after it reaches pending review', async () => {
    inngestState.enabled = true;
    const f = fixture({ status: 'queued', archivePath: null });

    await expect(f.service.processPending()).resolves.toEqual({ dispatched: 1 });
    expect(inngestState.sent).toHaveLength(1);
    expect(inngestState.sent[0]).toMatchObject({
      name: 'template-store/submit',
      data: { submissionId: 'sub-1' },
    });

    f.submission.status = 'pending_review';
    f.repository.pendingSubmissions.mockResolvedValue([]);
    await expect(f.service.processPending()).resolves.toEqual({ dispatched: 0 });
    expect(inngestState.sent).toHaveLength(1);
  });

  it('fails an unconsumed queued intent after the progress window and stops redispatching it', async () => {
    inngestState.enabled = true;
    const f = fixture({
      status: 'queued',
      archivePath: null,
      updatedAt: new Date(Date.now() - TEMPLATE_STORE_QUEUED_TIMEOUT_MS - 60_000),
    });
    f.repository.stalledSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);

    await expect(f.service.processPending()).resolves.toEqual({ dispatched: 0 });
    expect(f.submission.status).toBe('failed');
    expect(f.submission.errorCode).toBe('handler_unavailable');
    expect(f.submission.nextAttemptAt).toBeNull();
    expect(f.submission.errorMessage).toMatch(/re-sync/);
    expect(f.submission.errorMessage).toMatch(/queue may be busy/);
    expect(inngestState.sent).toEqual([]);
  });

  it('does not fail a queued intent that is still inside the progress window', async () => {
    inngestState.enabled = true;
    const f = fixture({
      status: 'queued',
      archivePath: null,
      updatedAt: new Date(Date.now() - TEMPLATE_STORE_QUEUED_TIMEOUT_MS + 60_000),
    });

    await expect(f.service.processPending()).resolves.toEqual({ dispatched: 1 });
    expect(f.submission.status).toBe('queued');
    expect(inngestState.sent).toHaveLength(1);
  });

  it('fails an unconsumed video intent once its renders finish and stops redispatching it', async () => {
    inngestState.enabled = true;
    const f = fixture({
      mode: 'video',
      status: 'rendering',
      archivePath: null,
      renders: [{ outputId: 'output-1', jobId: 'job-1', status: 'rendering' }],
      updatedAt: new Date(Date.now() - TEMPLATE_STORE_QUEUED_TIMEOUT_MS - 60_000),
    });
    f.repository.stalledSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);
    f.video.getJob.mockResolvedValue({ id: 'job-1', status: 'completed' });
    f.files.getSubmissionFileByJob.mockResolvedValue({
      id: 'file-1',
      folderId: null,
      path: 'render.mp4',
      metadata: { internal: 'design-submission', storageProviderId: 'bound-provider' },
    });

    await expect(f.service.processPending()).resolves.toEqual({ dispatched: 0 });
    expect(f.submission.status).toBe('failed');
    expect(f.submission.errorCode).toBe('handler_unavailable');
    expect(f.submission.errorMessage).toMatch(/renders finished/);
    expect(f.submission.errorMessage).toMatch(/re-sync/);
    expect(f.submission.nextAttemptAt).toBeNull();
    expect(f.files.hardDeleteFileRecord).toHaveBeenCalledWith('org-1', 'file-1');
    expect(f.notifications.notify).toHaveBeenCalledOnce();
    expect(inngestState.sent).toEqual([]);
  });

  it('keeps a stalled video intent active while a render is still running', async () => {
    inngestState.enabled = true;
    const f = fixture({
      mode: 'video',
      status: 'rendering',
      renders: [{ outputId: 'output-1', jobId: 'job-1', status: 'rendering' }],
      updatedAt: new Date(Date.now() - TEMPLATE_STORE_QUEUED_TIMEOUT_MS - 60_000),
    });
    f.repository.stalledSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);
    f.video.getJob.mockResolvedValue({ id: 'job-1', status: 'processing' });

    await expect(f.service.processPending()).resolves.toEqual({ dispatched: 0 });
    expect(f.submission.status).toBe('rendering');
    expect(f.submission.errorCode).toBeUndefined();
    expect(inngestState.sent).toEqual([]);
  });

  it('fails a stalled video intent promptly when its render already failed', async () => {
    inngestState.enabled = true;
    const f = fixture({
      mode: 'video',
      status: 'rendering',
      renders: [{ outputId: 'output-1', jobId: 'job-1', status: 'rendering' }],
      updatedAt: new Date(Date.now() - TEMPLATE_STORE_QUEUED_TIMEOUT_MS - 60_000),
    });
    f.repository.stalledSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);
    f.video.getJob.mockResolvedValue({ id: 'job-1', status: 'failed', error: 'renderer failed' });

    await expect(f.service.processPending()).resolves.toEqual({ dispatched: 0 });
    expect(f.submission.status).toBe('failed');
    expect(f.submission.errorCode).toBe('render_failed');
    expect(inngestState.sent).toEqual([]);
  });

  it('resumes a failed unconsumed intent so an operator can recover it after re-syncing Inngest', async () => {
    inngestState.enabled = true;
    const f = fixture({
      status: 'failed',
      errorCode: 'handler_unavailable',
      errorMessage: 'The submission never started processing.',
      archivePath: null,
    });

    await f.service.retry({ id: 'org-1' } as any, f.submission.id);

    expect(f.submission.status).toBe('queued');
    expect(f.submission.errorCode).toBeNull();
    expect(f.submission.errorMessage).toBeNull();
    expect(inngestState.sent).toHaveLength(1);
    expect(inngestState.sent[0]).toMatchObject({
      name: 'template-store/submit',
      data: { submissionId: 'sub-1' },
    });
  });

  it('restores the original error after re-cleanup and allows the submission to resume', async () => {
    inngestState.enabled = true;
    const f = fixture({
      mode: 'video',
      status: 'failed',
      errorCode: 'handler_unavailable',
      errorMessage: 'The submission never started processing.',
      archivePath: null,
      sourceDoc: videoDoc,
      renders: [{ outputId: 'output-1', jobId: 'job-old', status: 'rendering' }],
    });
    f.repository.cleanupPendingSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);
    f.files.getSubmissionFileByJob.mockResolvedValue(null);
    f.video.getJob
      .mockResolvedValueOnce({ id: 'job-old', status: 'processing' })
      .mockResolvedValue({ id: 'job-old', status: 'failed' });
    f.video.enqueueRender.mockResolvedValue({ id: 'job-new' });

    await f.service.processPending();
    expect(f.submission.errorCode).toBe('cleanup_pending');
    const preservedErrorCode = f.submission.cleanupErrorCode;

    await f.service.processPending();
    expect(f.submission.errorCode).toBe('handler_unavailable');
    expect(preservedErrorCode).toBe('handler_unavailable');
    expect(f.submission.cleanupErrorCode).toBeNull();
    expect(f.submission.renders[0].status).toBe('deleted');

    await f.service.retry({ id: 'org-1' } as any, f.submission.id, vi.fn(async () => undefined));

    expect(f.submission.status).toBe('rendering');
    expect(f.submission.errorCode).toBeNull();
    expect(f.submission.renders).toEqual([{
      outputId: 'output-1',
      jobId: 'job-new',
      status: 'rendering',
    }]);
    expect(inngestState.sent).toHaveLength(1);
  });

  it('recovers handler_unavailable from the preserved message when cleanupErrorCode is missing', async () => {
    const f = fixture({
      status: 'failed',
      errorCode: 'cleanup_pending',
      cleanupErrorCode: null,
      errorMessage: 'The submission never started processing. The connected Inngest app may not have the template-store handler registered; re-sync it, then resume this submission.',
      archivePath: null,
      renders: [],
    });
    f.repository.cleanupPendingSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);

    await f.service.processPending();

    expect(f.submission.status).toBe('failed');
    expect(f.submission.errorCode).toBe('handler_unavailable');
    expect(f.submission.cleanupErrorCode).toBeNull();
  });

  it('reserves replacement renders when resuming a cleaned-up video submission', async () => {
    inngestState.enabled = true;
    const sourceDoc = {
      version: 17,
      mode: 'video',
      outputs: [{ id: 'output-1', durationMs: 1000, tracks: [] }],
    };
    const f = fixture({
      mode: 'video',
      status: 'failed',
      errorCode: 'handler_unavailable',
      errorMessage: 'The submission never started processing.',
      archivePath: null,
      sourceDoc,
      renders: [{
        outputId: 'output-1',
        jobId: 'job-old',
        fileId: 'file-old',
        status: 'completed',
        bytes: renderBytes.length,
      }],
    });
    f.repository.cleanupPendingSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);
    f.files.getSubmissionFileByJob.mockResolvedValue(null);
    f.video.getJob.mockResolvedValue({ id: 'job-old', status: 'completed' });
    f.video.enqueueRender.mockResolvedValue({ id: 'job-new' });
    const allowance = vi.fn(async () => undefined);

    await f.service.processPending();
    expect(f.submission.renders[0].status).toBe('deleted');

    await f.service.retry({ id: 'org-1' } as any, f.submission.id, allowance);

    expect(allowance).not.toHaveBeenCalled();
    expect(f.video.enqueueRender).toHaveBeenCalledWith('org-1', expect.objectContaining({
      templateStoreSubmissionId: 'sub-1',
      composition: sourceDoc.outputs[0],
      uncharged: true,
    }), 'user-1');
    expect(f.submission.status).toBe('rendering');
    expect(f.submission.renders).toEqual([{
      outputId: 'output-1',
      jobId: 'job-new',
      status: 'rendering',
    }]);
    expect(inngestState.sent).toHaveLength(1);
  });

  it('preserves deleted render payment evidence across a partial allowance failure', async () => {
    const sourceDoc = {
      version: 17,
      mode: 'video',
      outputs: [
        { id: 'output-1', durationMs: 1000, tracks: [] },
        { id: 'output-2', durationMs: 1000, tracks: [] },
        { id: 'output-3', durationMs: 1000, tracks: [] },
      ],
    };
    const f = fixture({
      mode: 'video',
      status: 'failed',
      errorCode: 'handler_unavailable',
      errorMessage: 'The submission never started processing.',
      archivePath: null,
      sourceDoc,
      renders: [
        { outputId: 'output-1', jobId: 'job-old-1', status: 'deleted' },
        { outputId: 'output-2', jobId: 'job-old-2', status: 'deleted' },
        { outputId: 'output-3', jobId: 'job-old-3', status: 'deleted' },
      ],
    });
    f.video.getJob.mockImplementation(async (_org: string, id: string) => ({
      id,
      status: id === 'job-old-3' ? 'completed' : 'failed',
    }));
    f.video.enqueueRender.mockImplementation(async (_org: string, body: any) => ({
      id: `job-new-${body.composition.id}`,
    }));
    const allowance = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('No video-export credits'))
      .mockResolvedValueOnce(undefined);

    await f.service.retry({ id: 'org-1' } as any, f.submission.id, allowance);

    expect(f.submission.status).toBe('awaiting_credits');
    expect(allowance).toHaveBeenCalledTimes(2);
    expect(f.video.enqueueRender).toHaveBeenCalledTimes(1);
    expect(f.submission.renders).toEqual([
      { outputId: 'output-1', jobId: 'job-new-output-1', status: 'rendering' },
      { outputId: 'output-2', jobId: 'job-old-2', status: 'deleted' },
      { outputId: 'output-3', jobId: 'job-old-3', status: 'deleted' },
    ]);

    allowance.mockClear();
    await f.service.retry({ id: 'org-1' } as any, f.submission.id, allowance);

    expect(allowance).toHaveBeenCalledTimes(1);
    expect(f.video.enqueueRender).toHaveBeenCalledTimes(3);
    expect(f.video.enqueueRender).toHaveBeenNthCalledWith(3, 'org-1', expect.objectContaining({
      composition: sourceDoc.outputs[2],
      uncharged: true,
    }), 'user-1');
    expect(f.submission.status).toBe('rendering');
    expect(f.submission.renders).toEqual([
      { outputId: 'output-1', jobId: 'job-new-output-1', status: 'rendering' },
      { outputId: 'output-2', jobId: 'job-new-output-2', status: 'rendering' },
      { outputId: 'output-3', jobId: 'job-new-output-3', status: 'rendering' },
    ]);
  });

  it('still dispatches active intents when jobs are enabled', async () => {
    inngestState.enabled = true;
    const f = fixture();
    const doc = { version: 17, mode: 'image', outputs: [{ id: 'output-1', width: 1080, height: 1080, children: [] }] };
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc });
    f.designerDocs.validate.mockReturnValue(doc);
    f.store.request.mockResolvedValue(response(200, { sellerAgreement: { version: 'agreement-1' } }));

    await f.service.create({ id: 'org-1' } as any, { id: 'user-1' } as any, {
      designId: 'design-1', name: 'Launch', categories: ['coffee'],
      offers: [{ licenseType: 'non_exclusive', priceCents: 100 }], sellerAgreementVersion: 'agreement-1',
    } as any, 'image', undefined, f.jobsReady);

    expect(inngestState.sent.map((event) => event.data.submissionId)).toEqual(['sub-1']);
  });
});

describe('TemplateStoreSubmissionService preflight', () => {
  it('returns output geometry, page counts, rights signals, external hosts and missing assets', async () => {
    vi.stubEnv('FRONTEND_URL', 'https://app.postmill.ai');
    const f = fixture();
    const doc = {
      version: 17,
      mode: 'image',
      brandProfileId: 'brand-1',
      outputs: [{
        id: 'output-1', name: 'Story', formatId: 'story', width: 1080, height: 1920,
        children: [
          { fileId: 'file-1', src: 'https://cdn.stock.example/photo.jpg', fontFamily: 'Custom Sans' },
          { fileId: 'missing-2', src: 'https://app.postmill.ai/uploads/org-1/local.png' },
          { fileId: 'missing-3', src: 'https://cdn.third-party.example/uploads/photo.jpg' },
          { fontFamily: 'System Serif' },
        ],
        pages: [{ children: [] }, { children: [] }],
      }],
    };
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc });
    f.files.getFileById.mockImplementation(async (_org: string, id: string) => id === 'file-1' ? {
      id, folderId: null, path: 'photo.jpg', fileSize: 100,
      metadata: { source: 'unsplash', attribution: { author: 'Photographer' } },
    } : null);
    f.brands.getCustomFonts.mockResolvedValue([
      { family: 'Custom Sans', fileId: 'font-1' },
      { family: 'Unused Sans', fileId: 'font-2' },
    ]);
    const allowance = vi.fn(async () => null);

    const result = await f.service.preflight(
      { id: 'org-1' } as any,
      'design-1',
      { jobReady: false, jobError: 'Selling requires Inngest' },
      allowance
    );
    expect(result).toEqual({
      jobReady: false,
      jobError: 'Selling requires Inngest',
      docVersion: 17,
      mode: 'image',
      outputs: [{ id: 'output-1', name: 'Story', formatId: 'story', width: 1080, height: 1920, pageCount: 3 }],
      rights: {
        stock: true,
        customFonts: true,
        fontFamilies: ['Custom Sans'],
        externalHosts: ['cdn.stock.example', 'cdn.third-party.example'],
      },
      missingAssets: ['missing-2', 'missing-3'],
      videoExports: { required: 0, available: 0 },
    });
    expect(allowance).not.toHaveBeenCalled();
    expect(f.brands.getCustomFonts).toHaveBeenCalledWith('org-1', 'brand-1');
  });

  it('treats upload paths as local only on this instance origin', async () => {
    vi.stubEnv('FRONTEND_URL', 'https://app.postmill.ai');
    const f = fixture();
    const doc = {
      version: 17,
      mode: 'image',
      outputs: [{
        id: 'output-1', width: 1080, height: 1080,
        children: [
          { src: 'https://app.postmill.ai/uploads/org-1/local.png' },
          { src: 'https://app.postmill.ai/api/uploads/org-1/local-api.png' },
          { src: 'https://app.postmill.ai/download/local.png' },
          { src: 'https://cdn.third-party.example/uploads/photo.jpg' },
          { src: 'https://cdn.third-party.example/api/uploads/photo.jpg' },
          { src: 'https://app.postmill.ai.evil.example/uploads/photo.jpg' },
        ],
      }],
    };
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc });

    const result = await f.service.preflight({ id: 'org-1' } as any, 'design-1', { jobReady: true }, vi.fn());
    expect(result.rights).toEqual({
      stock: false,
      customFonts: false,
      fontFamilies: [],
      externalHosts: ['app.postmill.ai', 'app.postmill.ai.evil.example', 'cdn.third-party.example'],
    });
  });

  it('does not treat an absolute upload URL as local when the instance origin is unknown', async () => {
    vi.stubEnv('FRONTEND_URL', '');
    const f = fixture();
    const doc = {
      version: 17,
      mode: 'image',
      outputs: [{
        id: 'output-1', width: 1080, height: 1080,
        children: [
          { src: 'https://app.postmill.ai/uploads/local.png' },
          { src: 'https://cdn.third-party.example/api/uploads/photo.jpg' },
        ],
      }],
    };
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc });

    const result = await f.service.preflight({ id: 'org-1' } as any, 'design-1', { jobReady: true }, vi.fn());
    expect(result.rights.externalHosts).toEqual(['app.postmill.ai', 'cdn.third-party.example']);
  });

  it("reports another org's upload URL as external during preflight", async () => {
    vi.stubEnv('FRONTEND_URL', 'https://app.postmill.ai');
    const f = fixture();
    const doc = {
      version: 17,
      mode: 'image',
      outputs: [{
        id: 'output-1', width: 1080, height: 1080,
        children: [
          { fileId: 'file-1', src: 'https://app.postmill.ai/uploads/org-1/own.png' },
          { fileId: 'file-2', src: 'https://app.postmill.ai/uploads/org-2/foreign.png' },
        ],
      }],
    };
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc });
    f.files.getFileById.mockResolvedValue({
      id: 'file-1', folderId: null, path: 'own.png', fileSize: 100, metadata: {},
    });

    const result = await f.service.preflight(
      { id: 'org-1' } as any,
      'design-1',
      { jobReady: true },
      vi.fn()
    );

    expect(result.rights.externalHosts).toEqual(['app.postmill.ai']);
  });

  it('limits rights.fontFamilies to bundled custom fonts even when the document uses other families', async () => {
    const f = fixture();
    const doc = {
      version: 17,
      mode: 'image',
      outputs: [{
        id: 'output-1', width: 1080, height: 1080,
        children: [{ fontFamily: 'Arial' }, { fontFamily: 'Brand Serif' }],
      }],
    };
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Launch', doc });
    f.brands.getCustomFonts.mockResolvedValue([{ family: 'Brand Serif', fileId: 'font-1' }]);

    const result = await f.service.preflight({ id: 'org-1' } as any, 'design-1', { jobReady: true }, vi.fn());
    expect(result.rights).toEqual({
      stock: false,
      customFonts: true,
      fontFamilies: ['Brand Serif'],
      externalHosts: [],
    });
  });

  it('reports one required export per video output and preserves unlimited availability', async () => {
    const f = fixture();
    const doc = {
      version: 17,
      mode: 'video',
      outputs: [
        { id: 'output-1', width: 1080, height: 1920, tracks: [] },
        { id: 'output-2', width: 1920, height: 1080, tracks: [] },
      ],
    };
    f.designs.getDesign.mockResolvedValue({ id: 'design-1', name: 'Video', doc });
    const allowance = vi.fn(async () => null);

    const result = await f.service.preflight(
      { id: 'org-1' } as any,
      'design-1',
      { jobReady: true },
      allowance
    );
    expect(result.jobReady).toBe(true);
    expect(result.outputs).toEqual([
      { id: 'output-1', width: 1080, height: 1920, pageCount: 1 },
      { id: 'output-2', width: 1920, height: 1080, pageCount: 1 },
    ]);
    expect(result.videoExports).toEqual({ required: 2, available: null });
    expect(allowance).toHaveBeenCalledOnce();
  });
});

describe('TemplateStoreSubmissionService terminal outcome notices', () => {
  const notifyOptions = (title: string) => expect.objectContaining({
    orgId: 'org-1',
    category: 'media',
    title,
    targetUserIds: ['user-1'],
    inAppTargetUserId: 'user-1',
    link: '/media/designer?designId=design-1',
  });

  it('notifies the submitter once when the store accepts the package for review', async () => {
    const f = fixture({ status: 'queued', archivePath: null, archiveSha256: null, archiveBytes: 0 });
    f.store.request.mockResolvedValue(response(202, {
      id: 'store-template-1',
      status: 'pending_review',
      processingError: null,
    }));

    await f.service.processOne(f.submission.id);
    expect(f.notifications.notify).not.toHaveBeenCalled();

    await f.service.processOne(f.submission.id);
    expect(f.submission.status).toBe('pending_review');
    expect(f.notifications.notify).toHaveBeenCalledOnce();
    expect(f.notifications.notify).toHaveBeenCalledWith(notifyOptions('Your design is pending review'));
    expect(f.notifications.notify.mock.calls[0][0].message).toContain('“Launch”');
    // No channel cap: the media category's email/push/in-app preferences decide.
    expect(f.notifications.notify.mock.calls[0][0].channels).toBeUndefined();
    expect(f.notifications.notify.mock.calls[0][0].metadata).toEqual({
      templateStoreSubmissionId: 'sub-1',
      sellDesignOutcome: 'accepted',
      sellDesignStatus: 'pending_review',
    });
  });

  it('still records the accepted submission when the notice cannot be delivered', async () => {
    const f = fixture({ status: 'queued', archivePath: null, archiveSha256: null, archiveBytes: 0 });
    f.store.request.mockResolvedValue(response(202, {
      id: 'store-template-1',
      status: 'pending_review',
      processingError: null,
    }));
    f.notifications.notify.mockRejectedValue(new Error('email transport is down'));

    await f.service.processOne(f.submission.id);
    await f.service.processOne(f.submission.id);

    expect(f.submission.status).toBe('pending_review');
    expect(f.submission.storeTemplateId).toBe('store-template-1');
  });

  it('notifies the submitter when the queued handler never consumes the submission', async () => {
    inngestState.enabled = true;
    const f = fixture({
      status: 'queued',
      archivePath: null,
      updatedAt: new Date(Date.now() - TEMPLATE_STORE_QUEUED_TIMEOUT_MS - 60_000),
    });
    f.repository.stalledSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);

    await f.service.processPending();

    expect(f.submission.errorCode).toBe('handler_unavailable');
    expect(f.notifications.notify).toHaveBeenCalledOnce();
    expect(f.notifications.notify).toHaveBeenCalledWith(notifyOptions('Your Sell Design submission failed'));
    expect(f.notifications.notify.mock.calls[0][0].message).toMatch(/did not start in time/);
    expect(f.notifications.notify.mock.calls[0][0].message).not.toMatch(/re-sync/);
  });

  it('directs a stalled legacy unbound submission to start a new submission instead of resuming it', async () => {
    inngestState.enabled = true;
    const f = fixture({
      status: 'queued',
      storeOrigin: null,
      storeAccountId: null,
      archivePath: null,
      updatedAt: new Date(Date.now() - TEMPLATE_STORE_QUEUED_TIMEOUT_MS - 60_000),
    });
    f.repository.stalledSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);

    await f.service.processPending();

    expect(f.submission.errorCode).toBe('handler_unavailable');
    expect(f.notifications.notify).toHaveBeenCalledOnce();
    expect(f.notifications.notify).toHaveBeenCalledWith(notifyOptions('Your Sell Design submission failed'));
    const message = f.notifications.notify.mock.calls[0][0].message;
    expect(message).toMatch(/did not start in time/);
    expect(message).toMatch(/Open Sell Design and start a new submission/);
    expect(message).not.toMatch(/resume/i);
  });

  it('notifies the submitter when an expired submission needs reconciliation', async () => {
    const f = fixture({ status: 'ready' });
    f.repository.expiredSubmissions.mockResolvedValue([f.submission]);
    f.repository.pendingSubmissions.mockResolvedValue([]);

    await f.service.processPending();

    expect(f.submission.status).toBe('needs_reconciliation');
    expect(f.notifications.notify).toHaveBeenCalledOnce();
    expect(f.notifications.notify).toHaveBeenCalledWith(notifyOptions('Check your Sell Design submission'));
    expect(f.notifications.notify.mock.calls[0][0].message).toMatch(/expired before the store confirmed/);
  });

  it('announces a store approval noticed on a later read exactly once', async () => {
    const f = fixture({
      status: 'pending_review',
      storeTemplateId: 'store-1',
      listingEnrichedAt: new Date(),
      listingJson: null,
    });
    f.store.request.mockResolvedValue(response(200, { status: 'live', processingError: null }));

    await f.service.get({ id: 'org-1' } as any, f.submission.id);
    expect(f.submission.status).toBe('live');
    expect(f.notifications.notify).toHaveBeenCalledOnce();
    expect(f.notifications.notify).toHaveBeenCalledWith(notifyOptions('Your design is live'));

    await f.service.get({ id: 'org-1' } as any, f.submission.id);
    expect(f.notifications.notify).toHaveBeenCalledOnce();
  });

  it('announces a store rejection on a later read', async () => {
    const f = fixture({
      status: 'pending_review',
      storeTemplateId: 'store-1',
      listingEnrichedAt: new Date(),
      listingJson: null,
    });
    f.store.request.mockResolvedValue(response(200, { status: 'rejected', processingError: 'Policy' }));

    await f.service.get({ id: 'org-1' } as any, f.submission.id);

    expect(f.notifications.notify).toHaveBeenCalledOnce();
    expect(f.notifications.notify).toHaveBeenCalledWith(notifyOptions('Your design was not approved'));
  });

  it('does not announce non-terminal or unrecognized store states', async () => {
    const f = fixture({
      status: 'pending_review',
      storeTemplateId: 'store-1',
      listingEnrichedAt: new Date(),
      listingJson: null,
    });
    f.store.request.mockResolvedValue(response(200, { status: 'future_state', processingError: null }));

    await f.service.get({ id: 'org-1' } as any, f.submission.id);

    expect(f.submission.status).toBe('future_state');
    expect(f.notifications.notify).not.toHaveBeenCalled();
  });
});
