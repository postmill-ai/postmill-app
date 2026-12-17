import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DeepgramService } from './deepgram.service';

function makeService() {
  const orgMediaProviderSettings = {
    getConfigForProvider: vi.fn().mockResolvedValue({ credentials: { apiKey: 'k' }, version: 'v1' }),
  };
  const lifecycle = { createPendingJob: vi.fn(), completeJobWithBuffer: vi.fn() };
  const aiSettings = { getMediaJobById: vi.fn() };
  const readFile = vi.fn().mockResolvedValue(Buffer.from('audio-bytes'));
  const storageAdapter = { readFile };
  const storage = {
    resolveAdapterForFolder: vi.fn().mockResolvedValue(storageAdapter),
    resolveAdapterForFile: vi.fn().mockResolvedValue({ adapter: storageAdapter, configId: null }),
    getLocalAdapterForOrg: vi.fn().mockResolvedValue(storageAdapter),
  };
  const fileService = { getFileById: vi.fn() };
  const speechToTextWords = vi.fn().mockResolvedValue({ text: 'hello world', words: [] });
  const resolution = { resolveMedia: vi.fn().mockReturnValue({ speechToTextWords }) };
  const budget = {
    checkBudget: vi.fn().mockResolvedValue({ allowed: true }),
    recordSpend: vi.fn().mockResolvedValue(undefined),
    releaseReservation: vi.fn().mockResolvedValue(undefined),
  };

  const service = new DeepgramService(
    orgMediaProviderSettings as never,
    lifecycle as never,
    aiSettings as never,
    storage as never,
    fileService as never,
    resolution as never,
    budget as never,
  );
  return { service, lifecycle, aiSettings, fileService, readFile, speechToTextWords, budget };
}

describe('DeepgramService transcription source size ceiling (§6.2)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rejects a source whose stored size exceeds 250 MB before reading any bytes', async () => {
    const { service, fileService, readFile } = makeService();
    fileService.getFileById.mockResolvedValue({
      id: 'f1',
      organizationId: 'org-1',
      path: 'a.mp3',
      fileSize: 300 * 1024 * 1024,
      folderId: null,
    });

    await expect(service.transcribe('org-1', { fileId: 'f1' })).rejects.toThrow('too large');
    expect(readFile).not.toHaveBeenCalled();
  });

  it('backstops on the real byte length when the stored size is stale (0)', async () => {
    const { service, fileService, readFile } = makeService();
    fileService.getFileById.mockResolvedValue({
      id: 'f1',
      organizationId: 'org-1',
      path: 'a.mp3',
      fileSize: 0,
      folderId: null,
    });
    // fake an oversized buffer by length only — the code throws on buffer.length before use.
    readFile.mockResolvedValue({ length: 260 * 1024 * 1024 } as unknown as Buffer);

    await expect(service.transcribe('org-1', { fileId: 'f1' })).rejects.toThrow('too large');
  });

  it('transcribes a normal-sized source', async () => {
    const { service, fileService, speechToTextWords } = makeService();
    fileService.getFileById.mockResolvedValue({
      id: 'f1',
      organizationId: 'org-1',
      path: 'a.mp3',
      fileSize: 1024,
      folderId: null,
    });

    const result = await service.transcribe('org-1', { fileId: 'f1', model: 'nova-2' });

    expect(speechToTextWords).toHaveBeenCalled();
    expect(result.text).toBe('hello world');
  });
});

describe('DeepgramService budget admission and spend (KAN-1634)', () => {
  beforeEach(() => vi.clearAllMocks());

  const readyFile = (fileService: ReturnType<typeof makeService>['fileService']) =>
    fileService.getFileById.mockResolvedValue({
      id: 'f1',
      organizationId: 'org-1',
      path: 'a.mp3',
      fileSize: 1024,
      folderId: null,
    });

  it('refuses a transcription before reading the file when the org cap is exhausted', async () => {
    const { service, fileService, readFile, speechToTextWords, budget } = makeService();
    readyFile(fileService);
    budget.checkBudget.mockResolvedValue({ allowed: false, reason: 'org_budget_exceeded' });

    await expect(service.transcribe('org-1', { fileId: 'f1' })).rejects.toMatchObject({
      name: 'BudgetExceeded',
      message: 'org_budget_exceeded',
      scope: 'media',
      organizationId: 'org-1',
    });

    expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'deepgram', {
      reservationUsd: 0.01,
    });
    expect(readFile).not.toHaveBeenCalled();
    expect(speechToTextWords).not.toHaveBeenCalled();
    expect(budget.recordSpend).not.toHaveBeenCalled();
    expect(budget.releaseReservation).not.toHaveBeenCalled();
  });

  it('records the per-operation STT estimate after the provider returns and releases the lease', async () => {
    const { service, fileService, budget } = makeService();
    readyFile(fileService);
    budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-dg' });

    const result = await service.transcribe('org-1', {
      fileId: 'f1',
      model: 'nova-2',
      language: 'en',
    });

    expect(result.text).toBe('hello world');
    expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'deepgram', {
      reservationUsd: 0.01,
    });
    expect(budget.recordSpend).toHaveBeenCalledWith({
      id: expect.stringMatching(/^media-charge-/),
      scope: 'media',
      organizationId: 'org-1',
      provider: 'deepgram',
      model: 'nova-2',
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0.01,
      reservationId: 'res-dg',
    });
    expect(budget.releaseReservation).toHaveBeenCalledWith('res-dg');
  });

  it('records no spend when the provider call fails, and releases the lease', async () => {
    const { service, fileService, speechToTextWords, budget } = makeService();
    readyFile(fileService);
    speechToTextWords.mockRejectedValue(new Error('upstream down'));
    budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-dg-2' });

    await expect(service.transcribe('org-1', { fileId: 'f1' })).rejects.toThrow('upstream down');

    expect(budget.recordSpend).not.toHaveBeenCalled();
    expect(budget.releaseReservation).toHaveBeenCalledWith('res-dg-2');
  });

  it('releases the lease when the source is too large to read', async () => {
    const { service, fileService, budget } = makeService();
    fileService.getFileById.mockResolvedValue({
      id: 'f1',
      organizationId: 'org-1',
      path: 'a.mp3',
      fileSize: 300 * 1024 * 1024,
      folderId: null,
    });
    budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-dg-3' });

    await expect(service.transcribe('org-1', { fileId: 'f1' })).rejects.toThrow('too large');

    expect(budget.recordSpend).not.toHaveBeenCalled();
    expect(budget.releaseReservation).toHaveBeenCalledWith('res-dg-3');
  });

  it('retries a transient spend-log failure and still releases after the charge lands', async () => {
    const { service, fileService, budget } = makeService();
    readyFile(fileService);
    budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-dg-4' });
    budget.recordSpend
      .mockRejectedValueOnce(new Error('ledger connection reset'))
      .mockResolvedValueOnce(undefined);

    const result = await service.transcribe('org-1', { fileId: 'f1' });

    expect(result.text).toBe('hello world');
    expect(budget.recordSpend).toHaveBeenCalledTimes(2);
    const ids = budget.recordSpend.mock.calls.map(([arg]) => arg.id);
    expect(ids[0]).toEqual(expect.stringMatching(/^media-charge-/));
    expect(new Set(ids).size).toBe(1);
    expect(budget.releaseReservation).toHaveBeenCalledWith('res-dg-4');
  });

  it('reuses one charge id across retries after a post-commit spend failure', async () => {
    const { service, fileService, budget } = makeService();
    readyFile(fileService);
    budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-dg-post-commit' });
    const committedIds = new Set<string>();
    budget.recordSpend.mockImplementation(async (data: { id?: string }) => {
      const key = data.id ?? `auto-${committedIds.size}`;
      if (!committedIds.has(key)) {
        committedIds.add(key);
        throw new Error('ledger post-commit failure');
      }
      throw Object.assign(new Error('duplicate charge id'), { code: 'P2002' });
    });

    const result = await service.transcribe('org-1', { fileId: 'f1' });

    expect(result.text).toBe('hello world');
    expect(committedIds.size).toBe(1);
    expect(budget.recordSpend).toHaveBeenCalledTimes(2);
    const ids = budget.recordSpend.mock.calls.map(([arg]) => arg.id);
    expect(ids[0]).toEqual(expect.stringMatching(/^media-charge-/));
    expect(ids[1]).toBe(ids[0]);
    expect(budget.releaseReservation).toHaveBeenCalledWith('res-dg-post-commit');
  });

  it('keeps the admission lease as a backstop when spend recording keeps failing', async () => {
    const { service, fileService, budget } = makeService();
    readyFile(fileService);
    budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-dg-5' });
    budget.recordSpend.mockRejectedValue(new Error('ledger down'));

    const result = await service.transcribe('org-1', { fileId: 'f1' });

    expect(result.text).toBe('hello world');
    expect(budget.recordSpend).toHaveBeenCalledTimes(3);
    const ids = budget.recordSpend.mock.calls.map(([arg]) => arg.id);
    expect(ids[0]).toEqual(expect.stringMatching(/^media-charge-/));
    expect(new Set(ids).size).toBe(1);
    expect(budget.releaseReservation).not.toHaveBeenCalled();
  });
});

describe('DeepgramService saved transcript cost (KAN-1634)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('stamps the STT estimate on the saved job without recording a second charge', async () => {
    const { service, lifecycle, aiSettings, budget } = makeService();
    lifecycle.createPendingJob.mockResolvedValue({ id: 'job-1' });
    lifecycle.completeJobWithBuffer.mockResolvedValue(true);
    aiSettings.getMediaJobById.mockResolvedValue({ artifactUrl: 'documents/stt-job-1.txt' });

    const result = await service.saveTranscript('org-1', 'user-1', {
      text: 'hello world',
      segments: [],
    });

    expect(result).toEqual({ jobId: 'job-1', path: 'documents/stt-job-1.txt' });
    expect(lifecycle.createPendingJob).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        userId: 'user-1',
        provider: 'deepgram',
        operation: 'stt',
        costUsd: 0.01,
      }),
    );
    // The charge belongs to the provider call in `transcribe`; saving only records
    // the job-level cost, so no second spend row is written here.
    expect(budget.recordSpend).not.toHaveBeenCalled();
  });
});
