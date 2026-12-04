import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { createHash } from 'crypto';
import { FormData } from 'undici';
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
    findPairing: vi.fn(async () => ({ needsRepair: false, storeOrigin: 'https://templates.postmill.ai', scopes: 'profile:read templates:publish' })),
    pendingSubmissions: vi.fn(async () => [submission]),
    expiredSubmissions: vi.fn(async () => []),
    cleanupPendingSubmissions: vi.fn(async () => []),
    findSubmission: vi.fn(async () => submission),
    findSubmissionById: vi.fn(async () => submission),
    activeSubmissionForDesign: vi.fn(async () => null),
    latestSubmission: vi.fn(async () => submission),
    activeArtifactSubmissions: vi.fn(async () => []),
    createSubmission: vi.fn(async (data) => ({ ...submission, ...data })),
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
    getAdapter: vi.fn(async () => bound),
  };
  const files = {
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


describe('TemplateStoreSubmissionService reviewed recovery', () => {
  it.each([429, 502, 503])('keeps artifacts and replays after HTTP %s without extending expiry', async (status) => {
    const f = fixture();
    const expiry = f.submission.expiresAt;
    f.store.request.mockResolvedValue(response(status, { error: 'temporary' }));

    await f.service.processOne(f.submission.id, false);
    expect(f.submission.status).toBe('uncertain');
    expect(f.submission.expiresAt).toBe(expiry);
    expect(f.local.removeFile).not.toHaveBeenCalled();

    await f.service.processOne(f.submission.id, false);
    expect(f.submission.expiresAt).toBe(expiry);
    expect(f.store.request).toHaveBeenCalledTimes(2);
  });

  it('retains artifacts through pairing repair and replays the same key after reconnection', async () => {
    const f = fixture();
    f.store.request
      .mockRejectedValueOnce(new BadRequestException({ error: 'pairing_repair_required' }))
      .mockResolvedValueOnce(response(202, { id: 'store-template-recovered', status: 'submitted' }));

    await f.service.processOne(f.submission.id, false);
    expect(f.submission.status).toBe('ready');
    expect(f.submission.errorCode).toBe('pairing_repair_required');
    expect(f.local.removeFile).not.toHaveBeenCalled();

    await f.service.processOne(f.submission.id, false);
    expect(f.store.request.mock.calls.map((call) => call[2].headers['idempotency-key'])).toEqual(['stable-key', 'stable-key']);
    expect(f.submission.storeTemplateId).toBe('store-template-recovered');
  });

  it('stops at the upload attempt limit and expires a stale ready intent', async () => {
    const limited = fixture({ attempts: 8 });
    await limited.service.processOne(limited.submission.id, false);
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

    await f.service.processOne(f.submission.id, false);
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

    await f.service.processOne(f.submission.id, false);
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

  it('refuses cancellation while upload is in flight', async () => {
    const f = fixture({ status: 'uploading' });
    await expect(f.service.cancel({ id: 'org-1' } as any, f.submission.id)).rejects.toThrow('in flight');
    expect(f.repository.transitionSubmission).not.toHaveBeenCalled();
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
    } as any, 'video', vi.fn().mockResolvedValue(undefined));

    expect(f.submission.status).toBe('failed');
    expect(f.submission.errorCode).toBe('render_enqueue_failed');
  });
});
