import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import { TemplateStoreSubmissionService } from './template-store-submission.service';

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
    archivePath: 'archive.pdesign',
    archiveSha256: sha256(archive),
    archiveBytes: archive.length,
    renders: [],
    attempts: 0,
    nextAttemptAt: null,
    expiresAt: new Date(Date.now() + 10000),
    createdAt: new Date(),
    updatedAt: new Date(Date.now() - 600000),
    ...overrides,
  };
  const repository = {
    findPairing: vi.fn(async () => ({ needsRepair: false, scopes: 'profile:read templates:publish' })),
    pendingSubmissions: vi.fn(async () => [submission]),
    expiredSubmissions: vi.fn(async () => []),
    cleanupPendingSubmissions: vi.fn(async () => []),
    findSubmission: vi.fn(async () => submission),
    latestSubmission: vi.fn(async () => submission),
    activeArtifactSubmissions: vi.fn(async () => []),
    createSubmission: vi.fn(async (data) => ({ ...submission, ...data })),
    updateSubmission: vi.fn(async (_org, _id, data) => {
      Object.assign(submission, data);
      return submission;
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
    getAdapter: vi.fn(async () => bound),
  };
  const files = {
    getFileById: vi.fn(async () => ({
      id: 'file-1', folderId: null, path: 'missing-current.mp4', fileSize: renderBytes.length,
      metadata: { internal: 'design-submission', storageProviderId: 'bound-provider' },
    })),
    getSubmissionFileByJob: vi.fn(),
    hardDeleteFileRecord: vi.fn(async () => undefined),
  };
  const store = {
    request: vi.fn(),
    storeOrigin: vi.fn(() => 'https://templates.postmill.ai'),
  };
  const exports = { buildBundleForDoc: vi.fn(async () => ({ bytes: archive })) };
  const video = { enqueueRender: vi.fn(), getJob: vi.fn() };
  const designs = { getDesign: vi.fn() };
  const designerDocs = { validate: vi.fn((doc) => doc) };
  const service = new TemplateStoreSubmissionService(
    repository as any,
    store as any,
    designs as any,
    designerDocs as any,
    files as any,
    storage as any,
    exports as any,
    video as any
  );
  return { service, submission, repository, local, bound, storage, files, store, exports, video, designs, designerDocs };
}

beforeEach(() => {
  delete process.env.TEMPLATE_STORE_MAX_PART_BYTES;
  delete process.env.TEMPLATE_STORE_MAX_SUBMISSION_BYTES;
});

describe('TemplateStoreSubmissionService exact-byte intake', () => {
  it('replays the retained archive after a lost response without rebuilding and creates one store listing', async () => {
    const f = fixture();
    f.store.request
      .mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValueOnce(response(202, { id: 'store-template-1', status: 'submitted', processingError: null }));

    await f.service.processOne(f.submission.id, false);
    expect(f.submission.status).toBe('uncertain');
    expect(f.local.removeFile).not.toHaveBeenCalled();
    await f.service.processOne(f.submission.id, false);

    expect(f.exports.buildBundleForDoc).not.toHaveBeenCalled();
    expect(f.local.readFile).toHaveBeenCalledTimes(2);
    expect(f.store.request).toHaveBeenCalledTimes(2);
    for (const call of f.store.request.mock.calls) {
      expect(call[2].headers['idempotency-key']).toBe('stable-key');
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
      throw new Error('not local');
    });
    f.store.request.mockResolvedValue(response(202, { id: 'store-template-2', status: 'submitted', processingError: null }));

    await f.service.processOne(f.submission.id, false);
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
    }, 'video')).rejects.toThrow('store submission limit');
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
    }, 'video', allowance);

    expect(allowance).toHaveBeenCalledTimes(2);
    expect(f.video.enqueueRender).toHaveBeenCalledTimes(2);
    expect(f.video.enqueueRender).toHaveBeenNthCalledWith(2, 'org-1', expect.objectContaining({
      outputIndex: 1,
      templateStoreSubmissionId: f.submission.id,
    }));
  });

  it('passes through an unknown additive store status without coercing it', async () => {
    const f = fixture({ storeTemplateId: 'store-template-3', status: 'live' });
    f.store.request.mockResolvedValue(response(200, { id: 'store-template-3', status: 'future_state', processingError: null }));
    const result = await f.service.get({ id: 'org-1' } as any, 'sub-1');
    expect(result.status).toBe('future_state');
  });
});
