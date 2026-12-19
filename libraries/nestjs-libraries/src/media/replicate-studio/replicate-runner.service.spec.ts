import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ProviderUpstreamError } from '@postmill-ai/provider-kernel';
import { renderWorkDir } from '../design-render/render-job-spec';
import { BudgetExceeded } from '@postmill-ai/nestjs-libraries/ai/governance/errors';

const mockSafeFetch = vi.fn();
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (url: string, init?: RequestInit) => mockSafeFetch(url, init),
}));

const { mockResolveClipsToFiles } = vi.hoisted(() => ({
  mockResolveClipsToFiles: vi.fn(),
}));
vi.mock('./video-merge', () => ({
  resolveClipsToFiles: (...args: unknown[]) => mockResolveClipsToFiles(...args),
}));

import { ReplicateRunnerService } from './replicate-runner.service';
import { ReplicateCatalogService } from './replicate-catalog.service';
import { estimateBillableCost } from './replicate-cost';

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('ReplicateRunnerService', () => {
  let runner: ReplicateRunnerService;
  let mockCatalog: any;
  let mockAiSettings: any;
  let mockLifecycle: any;
  let mockStorage: any;
  let mockOrgMediaProviderSettings: any;
  let mockFileService: any;
  let mockVideoRender: any;
  let mockBudget: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSafeFetch.mockReset();
    mockResolveClipsToFiles.mockReset().mockResolvedValue([]);

    mockCatalog = {
      getReplicateKey: vi.fn().mockResolvedValue('test-key'),
      getModel: vi.fn().mockResolvedValue({ versionId: 'community-version' }),
    };

    mockAiSettings = {
      createMediaJob: vi.fn().mockResolvedValue({ id: 'job-1' }),
      updateMediaJob: vi.fn().mockResolvedValue({}),
      getMediaJobById: vi.fn().mockResolvedValue(null),
    };

    mockLifecycle = {
      createPendingJob: vi.fn().mockResolvedValue({ id: 'job-1' }),
      attachProviderJob: vi.fn().mockResolvedValue(undefined),
      failJob: vi.fn().mockResolvedValue(undefined),
      webhookUrlFor: vi.fn().mockReturnValue('https://api.example.com/webhook'),
      completeJobWithBuffer: vi.fn().mockResolvedValue(true),
    };

    mockStorage = {
      resolveAdapterForFolder: vi.fn().mockResolvedValue({
        getFileUrl: vi.fn().mockReturnValue('https://public.example.com/file.png'),
        readFile: vi.fn().mockResolvedValue(Buffer.from('file')),
      }),
      resolveAdapterForFile: vi.fn().mockResolvedValue({
        adapter: {
          getFileUrl: vi.fn().mockReturnValue('https://public.example.com/file.png'),
          readFile: vi.fn().mockResolvedValue(Buffer.from('file')),
        },
        configId: null,
      }),
      getLocalAdapterForOrg: vi.fn().mockResolvedValue({
        getFileUrl: vi.fn().mockReturnValue('https://local.example.com/file.png'),
        readFile: vi.fn().mockResolvedValue(Buffer.from('file')),
      }),
      assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    };

    mockOrgMediaProviderSettings = {};

    mockFileService = {
      getFileByPath: vi.fn().mockResolvedValue(null),
      getFileById: vi.fn().mockResolvedValue({
        id: 'file-1',
        path: 'uploads/file.png',
        folderId: 'folder-1',
        organizationId: 'org1',
        fileSize: 1234,
      }),
    };

    mockVideoRender = {
      enqueueMerge: vi.fn().mockResolvedValue({ jobId: 'merge-job-1' }),
    };

    mockBudget = {
      checkBudget: vi.fn().mockResolvedValue({ allowed: true, reservationId: 'res-1' }),
      recordSpend: vi.fn().mockResolvedValue(undefined),
      releaseReservation: vi.fn().mockResolvedValue(undefined),
    };

    runner = new ReplicateRunnerService(
      mockCatalog as ReplicateCatalogService,
      mockAiSettings,
      mockLifecycle,
      mockStorage,
      mockOrgMediaProviderSettings,
      mockFileService,
      mockVideoRender,
      mockBudget,
    );
  });

  describe('runSync', () => {
    it('calls the official model URL without a version', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({
          id: 'pred-1',
          status: 'succeeded',
          output: 'https://rep/out.png',
        }),
      );

      const result = await runner.runSync('org1', '', {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'cat' },
        operation: 'image',
      });

      expect(result).toMatchObject({
        status: 'succeeded',
        kind: 'image',
        urls: ['https://rep/out.png'],
      });

      const url = mockSafeFetch.mock.calls[0][0];
      expect(url).toBe(
        'https://api.replicate.com/v1/models/black-forest-labs/flux-dev/predictions',
      );
      const init = mockSafeFetch.mock.calls[0][1] as RequestInit;
      const body = JSON.parse(init.body as string);
      expect(body).not.toHaveProperty('version');
      expect(init.headers).toMatchObject({
        // Must stay under safeFetch's 30s budget — a longer hold is aborted
        // client-side first, orphaning a running (billing) prediction.
        Prefer: 'wait=25',
        Authorization: 'Bearer test-key',
      });
    });

    it('records spend once the sync run succeeds', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({
          id: 'pred-1',
          status: 'succeeded',
          output: 'https://rep/out.png',
        }),
      );

      await runner.runSync('org1', 'user-1', {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'cat' },
        operation: 'image',
      });

      expect(mockBudget.checkBudget).toHaveBeenCalledWith(
        'media',
        'org1',
        'replicate',
        { reservationUsd: 0.025 },
      );
      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(1);
      expect(mockBudget.recordSpend).toHaveBeenCalledWith({
        id: expect.stringMatching(/^media-charge-replicate-/),
        scope: 'media',
        organizationId: 'org1',
        userId: 'user-1',
        provider: 'replicate',
        model: 'black-forest-labs/flux-dev',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.025,
        reservationId: 'res-1',
      });
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('reconciles a post-commit sync image spend failure under one charge id', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({
          id: 'pred-1',
          status: 'succeeded',
          output: 'https://rep/out.png',
        }),
      );
      const committedIds = new Set<string>();
      mockBudget.recordSpend.mockImplementation(async (data: { id?: string }) => {
        // Model AISpendLog: a missing id gets a fresh cuid on every create,
        // while a repeated explicit id hits the primary key (P2002).
        const key = data.id ?? `auto-${committedIds.size}`;
        if (!committedIds.has(key)) {
          committedIds.add(key);
          throw new Error('ledger post-commit failure');
        }
        throw Object.assign(new Error('duplicate charge id'), { code: 'P2002' });
      });

      await expect(
        runner.runSync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        }),
      ).resolves.toMatchObject({
        status: 'succeeded',
        kind: 'image',
        urls: ['https://rep/out.png'],
      });

      expect(committedIds.size).toBe(1);
      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(2);
      const ids = mockBudget.recordSpend.mock.calls.map(([arg]) => arg.id);
      expect(ids[0]).toEqual(expect.stringMatching(/^media-charge-replicate-/));
      expect(ids[1]).toBe(ids[0]);
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('reconciles a post-commit sync STT spend failure under one charge id', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({
          id: 'pred-stt',
          status: 'succeeded',
          output: 'hello world',
        }),
      );
      const committedIds = new Set<string>();
      mockBudget.recordSpend.mockImplementation(async (data: { id?: string }) => {
        const key = data.id ?? `auto-${committedIds.size}`;
        if (!committedIds.has(key)) {
          committedIds.add(key);
          throw new Error('ledger post-commit failure');
        }
        throw Object.assign(new Error('duplicate charge id'), { code: 'P2002' });
      });

      await expect(
        runner.runSync('org1', 'user-1', {
          modelId: 'openai/whisper',
          input: { audio: 'https://example.com/a.mp3' },
          operation: 'stt',
        }),
      ).resolves.toEqual({
        status: 'succeeded',
        kind: 'text',
        text: 'hello world',
      });

      expect(committedIds.size).toBe(1);
      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(2);
      const ids = mockBudget.recordSpend.mock.calls.map(([arg]) => arg.id);
      expect(ids[0]).toEqual(expect.stringMatching(/^media-charge-replicate-/));
      expect(ids[1]).toBe(ids[0]);
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('reserves and records the media facade image default for an unpriced model', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({
          id: 'pred-1',
          status: 'succeeded',
          output: 'https://rep/out.png',
        }),
      );

      await runner.runSync('org1', 'user-1', {
        modelId: 'nightmareai/real-esrgan',
        input: { image: 'https://rep/in.png' },
        operation: 'image',
      });

      // Not in PRICE_MAP: admission falls back to the facade's image default so
      // the run still consumes headroom instead of reserving zero.
      expect(mockBudget.checkBudget).toHaveBeenCalledWith(
        'media',
        'org1',
        'replicate',
        { reservationUsd: 0.04 },
      );
      expect(mockBudget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({ costUsd: 0.04 }),
      );
    });

    it('refuses a sync run before calling the provider when the budget is exhausted', async () => {
      mockBudget.checkBudget.mockResolvedValue({
        allowed: false,
        reason: 'org_budget_exceeded',
      });

      const err = await runner
        .runSync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        })
        .catch((e) => e);

      expect(err).toBeInstanceOf(BudgetExceeded);
      expect(err.message).toBe('org_budget_exceeded');
      expect(mockSafeFetch).not.toHaveBeenCalled();
      expect(mockBudget.recordSpend).not.toHaveBeenCalled();
    });

    it.each([
      ['failed', 'NSFW', 'NSFW'],
      ['canceled', undefined, 'Generation failed'],
    ])(
      'returns the structured provider failure for a %s sync image prediction',
      async (status, providerError, expectedError) => {
        mockSafeFetch.mockResolvedValue(
          jsonResponse({
            id: 'pred-1',
            status,
            ...(providerError ? { error: providerError } : {}),
          }),
        );

        const result = await runner.runSync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        });

        expect(result).toEqual({
          status: 'error',
          kind: 'image',
          error: expectedError,
        });
        expect(mockBudget.recordSpend).not.toHaveBeenCalled();
        expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
      },
    );

    it('returns a structured error when a nonterminal sync image response has no prediction id', async () => {
      mockSafeFetch.mockResolvedValue(jsonResponse({ status: 'processing' }));

      const result = await runner.runSync('org1', 'user-1', {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'cat' },
        operation: 'image',
      });

      expect(result).toEqual({
        status: 'error',
        kind: 'image',
        error: 'Replicate returned no prediction id',
      });
      expect(mockBudget.recordSpend).not.toHaveBeenCalled();
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('does not consume platform credits for image generation (BYOK)', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({
          id: 'pred-1',
          status: 'starting',
        }),
      );

      const result = await runner.runSync(
        'org1',
        '',
        {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        },
        { creditType: 'ai_images' },
      );

      // No subscriptionService in this service; creditType is preserved in the job row only.
      expect(result).toMatchObject({ status: 'pending', kind: 'image' });
      expect(mockAiSettings.createMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ creditType: 'ai_images' }),
      );
      // The pending job can fail later, so its charge id must be job-keyed for
      // the KAN-1549 reversal to find it.
      expect(mockBudget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'media-charge-job-1' }),
      );
      expect(mockAiSettings.updateMediaJob).toHaveBeenCalledWith('org1', 'job-1', {
        costUsd: 0.025,
      });
    });

    it('still returns the tracked job when the post-acceptance cost update fails', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({
          id: 'pred-1',
          status: 'starting',
        }),
      );
      mockAiSettings.updateMediaJob.mockRejectedValueOnce(new Error('db down'));

      const result = await runner.runSync('org1', 'user-1', {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'cat' },
        operation: 'image',
      });

      expect(result).toMatchObject({ status: 'pending', kind: 'image', jobId: 'job-1' });
      expect(mockAiSettings.updateMediaJob).toHaveBeenCalledWith('org1', 'job-1', {
        costUsd: 0.025,
      });
    });

    it('retries a transient spend-log failure on an accepted pending sync run', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-1', status: 'starting' }),
      );
      mockBudget.recordSpend
        .mockRejectedValueOnce(new Error('ledger connection reset'))
        .mockResolvedValueOnce(undefined);

      const result = await runner.runSync('org1', 'user-1', {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'cat' },
        operation: 'image',
      });

      expect(result).toMatchObject({ status: 'pending', kind: 'image', jobId: 'job-1' });
      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(2);
      expect(mockAiSettings.updateMediaJob).toHaveBeenCalledWith('org1', 'job-1', {
        costUsd: 0.025,
      });
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('keeps the reservation lease when a succeeded sync run cannot record spend', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({
          id: 'pred-1',
          status: 'succeeded',
          output: 'https://rep/out.png',
        }),
      );
      mockBudget.recordSpend.mockRejectedValue(new Error('ledger down'));

      await expect(
        runner.runSync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        }),
      ).resolves.toMatchObject({
        status: 'succeeded',
        kind: 'image',
        urls: ['https://rep/out.png'],
      });

      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(3);
      const ids = mockBudget.recordSpend.mock.calls.map(([arg]) => arg.id);
      expect(ids[0]).toEqual(expect.stringMatching(/^media-charge-replicate-/));
      expect(new Set(ids).size).toBe(1);
      expect(mockBudget.releaseReservation).not.toHaveBeenCalled();
    });

    it('keeps the reservation lease when a pending sync run cannot record spend', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-1', status: 'starting' }),
      );
      mockBudget.recordSpend.mockRejectedValue(new Error('ledger down'));

      const result = await runner.runSync('org1', 'user-1', {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'cat' },
        operation: 'image',
      });

      expect(result).toMatchObject({ status: 'pending', kind: 'image', jobId: 'job-1' });
      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(3);
      expect(mockAiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(mockBudget.releaseReservation).not.toHaveBeenCalled();
    });

    it('KAN-2494: retries a transient sync job create failure and charges the tracked job', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-sync', status: 'starting' }),
      );
      mockAiSettings.createMediaJob
        .mockRejectedValueOnce(new Error('connection reset'))
        .mockResolvedValueOnce({ id: 'job-sync' });

      const result = await runner.runSync('org1', 'user-1', {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'cat' },
        operation: 'image',
      });

      expect(result).toEqual({ status: 'pending', kind: 'image', jobId: 'job-sync' });
      expect(mockAiSettings.createMediaJob).toHaveBeenCalledTimes(2);
      const calls = mockAiSettings.createMediaJob.mock.calls;
      expect(calls[0][0].id).toBeTruthy();
      expect(calls[0][0].id).toBe(calls[1][0].id);
      expect(calls[0][0].artifactUrl).toBe('pending://pred-sync');
      expect(mockBudget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'media-charge-job-sync',
          reservationId: 'res-1',
        }),
      );
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('KAN-2494: recovers the committed sync job after a duplicate-id error', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-sync-dup', status: 'starting' }),
      );
      let createdJobId: string | undefined;
      mockAiSettings.createMediaJob.mockImplementationOnce(async (data: any) => {
        createdJobId = data.id;
        mockAiSettings.getMediaJobById.mockResolvedValueOnce({ id: data.id });
        throw Object.assign(new Error('unique constraint'), { code: 'P2002' });
      });

      const result = await runner.runSync('org1', 'user-1', {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'cat' },
        operation: 'image',
      });

      expect(result).toEqual({
        status: 'pending',
        kind: 'image',
        jobId: createdJobId,
      });
      expect(mockAiSettings.createMediaJob).toHaveBeenCalledTimes(1);
      expect(mockAiSettings.getMediaJobById).toHaveBeenCalledWith('org1', createdJobId);
      expect(mockBudget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({ id: `media-charge-${createdJobId}` }),
      );
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('KAN-2494: charges and preserves the prediction id when sync job creation keeps failing', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-sync-fail', status: 'starting' }),
      );
      mockAiSettings.createMediaJob.mockRejectedValue(new Error('db down'));

      await expect(
        runner.runSync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        }),
      ).rejects.toThrow(/pred-sync-fail/);

      expect(mockAiSettings.createMediaJob).toHaveBeenCalledTimes(3);
      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(1);
      expect(mockBudget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          id: expect.stringMatching(/^media-charge-replicate-/),
          costUsd: 0.025,
          reservationId: 'res-1',
        }),
      );
      expect(mockAiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('KAN-2494: keeps the lease when sync job creation and spend recording both fail', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-sync-leased', status: 'starting' }),
      );
      mockAiSettings.createMediaJob.mockRejectedValue(new Error('db down'));
      mockBudget.recordSpend.mockRejectedValue(new Error('ledger down'));

      await expect(
        runner.runSync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        }),
      ).rejects.toThrow(/pred-sync-leased/);

      expect(mockAiSettings.createMediaJob).toHaveBeenCalledTimes(3);
      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(3);
      expect(mockBudget.releaseReservation).not.toHaveBeenCalled();
    });

    it('resolves fileId inputs to public https URLs', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({
          id: 'pred-1',
          status: 'succeeded',
          output: 'https://rep/out.png',
        }),
      );

      await runner.runSync('org1', '', {
        modelId: 'black-forest-labs/flux-dev',
        input: { image: { fileId: 'file-1' } },
        operation: 'image',
      });

      const init = mockSafeFetch.mock.calls[0][1] as RequestInit;
      const body = JSON.parse(init.body as string);
      expect(body.input.image).toBe('https://public.example.com/file.png');
    });

    it('throws ForbiddenException when file belongs to another org', async () => {
      mockFileService.getFileById.mockResolvedValue({
        id: 'file-1',
        path: 'uploads/file.png',
        folderId: 'folder-1',
        organizationId: 'org2',
      });

      await expect(
        runner.runSync('org1', '', {
          modelId: 'black-forest-labs/flux-dev',
          input: { image: { fileId: 'file-1' } },
          operation: 'image',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('1.5: rejects an off-allowlist modelId with BadRequestException (no provider call)', async () => {
      await expect(
        runner.runSync('org1', '', {
          modelId: 'attacker/expensive-model',
          input: { prompt: 'cat' },
          operation: 'image',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mockSafeFetch).not.toHaveBeenCalled();
    });

    it('extracts the preferred URL from an object output (named artifacts)', async () => {
      // riffusion-style output shape — the sync path must not drop it either.
      mockSafeFetch.mockResolvedValue(
        jsonResponse({
          id: 'pred-obj',
          status: 'succeeded',
          output: {
            spectrogram: 'https://rep/spectrogram.jpg',
            audio: 'https://rep/gen_sound.wav',
          },
        }),
      );

      const result = await runner.runSync('org1', '', {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'cat' },
        operation: 'image',
      });

      expect(result).toMatchObject({
        status: 'succeeded',
        kind: 'image',
        urls: ['https://rep/gen_sound.wav'],
      });
    });

    it.each([
      ['starting', 'pred-stt-starting'],
      ['processing', 'pred-stt-processing'],
    ])(
      'KAN-2579 proof-of-exploit: tracks an accepted %s STT prediction and settles its spend',
      async (status, predictionId) => {
        mockSafeFetch.mockResolvedValue(
          jsonResponse({ id: predictionId, status }),
        );

        const result = await runner.runSync('org1', 'user-1', {
          modelId: 'openai/whisper',
          input: { audio: 'https://example.com/a.mp3' },
          operation: 'stt',
        });

        expect(result).toEqual({
          status: 'pending',
          kind: 'text',
          jobId: 'job-1',
        });
        expect(mockAiSettings.createMediaJob).toHaveBeenCalledWith(
          expect.objectContaining({
            organizationId: 'org1',
            provider: 'replicate',
            operation: 'stt',
            model: 'openai/whisper',
            artifactUrl: `pending://${predictionId}`,
            status: 'pending',
          }),
        );
        expect(mockBudget.recordSpend).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'media-charge-job-1',
            costUsd: 0.01,
            reservationId: 'res-1',
          }),
        );
        expect(mockAiSettings.updateMediaJob).toHaveBeenCalledWith('org1', 'job-1', {
          costUsd: 0.01,
        });
        expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
      },
    );

    it.each([
      ['starting', 'pred-stt-folder-starting'],
      ['processing', 'pred-stt-folder-processing'],
    ])(
      'KAN-2579: persists the selected save folder on an accepted %s STT job',
      async (status, predictionId) => {
        mockSafeFetch.mockResolvedValue(
          jsonResponse({ id: predictionId, status }),
        );

        const result = await runner.runSync('org1', 'user-1', {
          modelId: 'openai/whisper',
          input: { audio: 'https://example.com/a.mp3' },
          operation: 'stt',
          folderId: 'byo-folder',
        });

        expect(result).toEqual({
          status: 'pending',
          kind: 'text',
          jobId: 'job-1',
        });
        expect(mockAiSettings.createMediaJob).toHaveBeenCalledWith(
          expect.objectContaining({
            organizationId: 'org1',
            operation: 'stt',
            folderId: 'byo-folder',
            artifactUrl: `pending://${predictionId}`,
            status: 'pending',
          }),
        );
      },
    );

    it('KAN-2579: keeps the reservation lease when a pending STT run cannot record spend', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-stt-starting', status: 'starting' }),
      );
      mockBudget.recordSpend.mockRejectedValue(new Error('ledger down'));

      const result = await runner.runSync('org1', 'user-1', {
        modelId: 'openai/whisper',
        input: { audio: 'https://example.com/a.mp3' },
        operation: 'stt',
      });

      expect(result).toEqual({
        status: 'pending',
        kind: 'text',
        jobId: 'job-1',
      });
      expect(mockAiSettings.createMediaJob).toHaveBeenCalledTimes(1);
      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(3);
      expect(mockBudget.releaseReservation).not.toHaveBeenCalled();
    });

    it('KAN-2579: charges and preserves the prediction id when accepted STT job creation fails', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-stt-fail', status: 'processing' }),
      );
      mockAiSettings.createMediaJob.mockRejectedValue(new Error('db down'));

      await expect(
        runner.runSync('org1', 'user-1', {
          modelId: 'openai/whisper',
          input: { audio: 'https://example.com/a.mp3' },
          operation: 'stt',
        }),
      ).rejects.toThrow(/pred-stt-fail/);

      expect(mockAiSettings.createMediaJob).toHaveBeenCalledTimes(3);
      expect(mockBudget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          id: expect.stringMatching(/^media-charge-replicate-/),
          costUsd: 0.01,
          reservationId: 'res-1',
        }),
      );
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it.each([
      ['failed', 'bad audio', 'bad audio'],
      ['canceled', undefined, 'Transcription failed'],
    ])(
      'KAN-2579: returns the structured provider failure for a %s STT prediction',
      async (status, providerError, expectedError) => {
        mockSafeFetch.mockResolvedValue(
          jsonResponse({
            id: 'pred-stt',
            status,
            ...(providerError ? { error: providerError } : {}),
          }),
        );

        const result = await runner.runSync('org1', 'user-1', {
          modelId: 'openai/whisper',
          input: { audio: 'https://example.com/a.mp3' },
          operation: 'stt',
        });

        expect(result).toEqual({
          status: 'error',
          kind: 'text',
          error: expectedError,
        });
        expect(mockAiSettings.createMediaJob).not.toHaveBeenCalled();
        expect(mockBudget.recordSpend).not.toHaveBeenCalled();
        expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
      },
    );

    it('KAN-2579: returns a structured error when a nonterminal STT response has no prediction id', async () => {
      mockSafeFetch.mockResolvedValue(jsonResponse({ status: 'processing' }));

      const result = await runner.runSync('org1', 'user-1', {
        modelId: 'openai/whisper',
        input: { audio: 'https://example.com/a.mp3' },
        operation: 'stt',
      });

      expect(result).toEqual({
        status: 'error',
        kind: 'text',
        error: 'Replicate returned no prediction id',
      });
      expect(mockAiSettings.createMediaJob).not.toHaveBeenCalled();
      expect(mockBudget.recordSpend).not.toHaveBeenCalled();
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('returns STT transcript text without creating a media job', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({
          id: 'pred-stt',
          status: 'succeeded',
          output: 'hello world',
        }),
      );

      const result = await runner.runSync('org1', '', {
        modelId: 'openai/whisper',
        input: { audio: 'https://example.com/a.mp3' },
        operation: 'stt',
      });

      expect(result).toEqual({
        status: 'succeeded',
        kind: 'text',
        text: 'hello world',
      });
      // Transcript-only: no artifact, so no job row and no storage write.
      expect(mockAiSettings.createMediaJob).not.toHaveBeenCalled();
      expect(mockLifecycle.createPendingJob).not.toHaveBeenCalled();
    });
  });

  describe('runAsync', () => {
    it('records spend and the job cost only after the provider accepts the run', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-2', status: 'starting' }),
      );

      await runner.runAsync('org1', 'user-1', {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'cat' },
        operation: 'image',
      });

      const jobParams = mockLifecycle.createPendingJob.mock.calls[0][0];
      expect(jobParams.costUsd).toBeUndefined();
      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(1);
      expect(mockBudget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'media-charge-job-1',
          organizationId: 'org1',
          userId: 'user-1',
          provider: 'replicate',
          model: 'black-forest-labs/flux-dev',
          scope: 'media',
          costUsd: 0.025,
          reservationId: 'res-1',
        }),
      );
      expect(mockAiSettings.updateMediaJob).toHaveBeenCalledWith('org1', 'job-1', {
        costUsd: 0.025,
      });
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('retries a transient spend-log failure on an accepted async run', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-2', status: 'starting' }),
      );
      mockBudget.recordSpend
        .mockRejectedValueOnce(new Error('ledger connection reset'))
        .mockResolvedValueOnce(undefined);

      await expect(
        runner.runAsync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        }),
      ).resolves.toEqual({ jobId: 'job-1' });

      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(2);
      expect(mockAiSettings.updateMediaJob).toHaveBeenCalledWith('org1', 'job-1', {
        costUsd: 0.025,
      });
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('keeps the reservation lease when an accepted async run cannot record spend', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-2', status: 'starting' }),
      );
      mockBudget.recordSpend.mockRejectedValue(new Error('ledger down'));

      await expect(
        runner.runAsync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        }),
      ).resolves.toEqual({ jobId: 'job-1' });

      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(3);
      expect(mockAiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(mockLifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'pred-2', 'org1');
      expect(mockBudget.releaseReservation).not.toHaveBeenCalled();
    });

    it('attaches the provider prediction and returns the tracked job when the cost update fails', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-2', status: 'starting' }),
      );
      const warn = vi.spyOn((runner as any)._logger, 'warn').mockImplementation(() => undefined);
      mockAiSettings.updateMediaJob.mockRejectedValueOnce(
        new Error('db down at https://db.example.com/cost?token=secret'),
      );

      const result = await runner.runAsync('org1', 'user-1', {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'cat' },
        operation: 'image',
      });

      expect(result).toEqual({ jobId: 'job-1' });
      expect(mockLifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'pred-2', 'org1');
      expect(mockLifecycle.attachProviderJob.mock.invocationCallOrder[0]).toBeLessThan(
        mockBudget.recordSpend.mock.invocationCallOrder[0],
      );
      expect(mockAiSettings.updateMediaJob).toHaveBeenCalledWith('org1', 'job-1', {
        costUsd: 0.025,
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Replicate job cost write failed'));
      expect(warn.mock.calls[0][0]).not.toContain('token=secret');
      warn.mockRestore();
    });

    it('KAN-2494: retries a transient provider attach failure and charges the tracked job', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-attach-retry', status: 'starting' }),
      );
      mockLifecycle.attachProviderJob
        .mockRejectedValueOnce(new Error('connection reset'))
        .mockResolvedValueOnce(undefined);

      const result = await runner.runAsync('org1', 'user-1', {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'cat' },
        operation: 'image',
      });

      expect(result).toEqual({ jobId: 'job-1' });
      expect(mockLifecycle.attachProviderJob).toHaveBeenCalledTimes(2);
      expect(mockLifecycle.attachProviderJob).toHaveBeenLastCalledWith(
        'job-1',
        'pred-attach-retry',
        'org1',
      );
      expect(mockBudget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'media-charge-job-1', reservationId: 'res-1' }),
      );
      expect(mockLifecycle.failJob).not.toHaveBeenCalled();
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('KAN-2494: records the charge and fails the untracked job when provider attach keeps failing', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-attach-fail', status: 'starting' }),
      );
      const warn = vi.spyOn((runner as any)._logger, 'warn').mockImplementation(() => undefined);
      mockLifecycle.attachProviderJob.mockRejectedValue(
        new Error('db down at https://db.example.com/attach?token=secret'),
      );

      await expect(
        runner.runAsync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        }),
      ).rejects.toThrow(/pred-attach-fail/);

      expect(mockLifecycle.attachProviderJob).toHaveBeenCalledTimes(3);
      expect(mockBudget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'media-charge-job-1',
          costUsd: 0.025,
          reservationId: 'res-1',
        }),
      );
      expect(mockAiSettings.updateMediaJob).toHaveBeenCalledWith('org1', 'job-1', {
        costUsd: 0.025,
      });
      expect(mockLifecycle.failJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1' }),
        expect.stringContaining('pred-attach-fail'),
        { reverseSpend: false },
      );
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
      expect(
        warn.mock.calls.some(([msg]) => String(msg).includes('token=secret')),
      ).toBe(false);
      warn.mockRestore();
    });

    it('KAN-2494: keeps the lease and still fails the untracked job when attach and spend both fail', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-attach-leased', status: 'starting' }),
      );
      const warn = vi.spyOn((runner as any)._logger, 'warn').mockImplementation(() => undefined);
      mockLifecycle.attachProviderJob.mockRejectedValue(new Error('db down'));
      mockBudget.recordSpend.mockRejectedValue(new Error('ledger down'));

      await expect(
        runner.runAsync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        }),
      ).rejects.toThrow(/pred-attach-leased/);

      expect(mockBudget.recordSpend).toHaveBeenCalledTimes(3);
      expect(mockAiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(mockLifecycle.failJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1' }),
        expect.stringContaining('pred-attach-leased'),
        { reverseSpend: false },
      );
      expect(mockBudget.releaseReservation).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('reserves and records the media facade audio default for an unpriced model', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-2', status: 'starting' }),
      );

      await runner.runAsync('org1', 'user-1', {
        modelId: 'meta/musicgen',
        input: { prompt: 'ambient' },
        operation: 'audio',
      });

      expect(mockBudget.checkBudget).toHaveBeenCalledWith(
        'media',
        'org1',
        'replicate',
        { reservationUsd: 0.1 },
      );
      expect(mockBudget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({ costUsd: 0.1 }),
      );
      expect(mockAiSettings.updateMediaJob).toHaveBeenCalledWith('org1', 'job-1', {
        costUsd: 0.1,
      });
    });

    it('refuses an async run before creating a job when the budget is exhausted', async () => {
      mockBudget.checkBudget.mockResolvedValue({
        allowed: false,
        reason: 'org_budget_exceeded',
      });

      await expect(
        runner.runAsync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        }),
      ).rejects.toBeInstanceOf(BudgetExceeded);

      expect(mockLifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(mockSafeFetch).not.toHaveBeenCalled();
      expect(mockBudget.recordSpend).not.toHaveBeenCalled();
    });

    it('leaves a rejected submission uncharged so a later reversal cannot credit it', async () => {
      mockSafeFetch.mockRejectedValue(new Error('Insufficient credit'));

      await expect(
        runner.runAsync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        }),
      ).rejects.toThrow('Insufficient credit');

      expect(mockBudget.recordSpend).not.toHaveBeenCalled();
      expect(mockAiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(mockBudget.releaseReservation).toHaveBeenCalledWith('res-1');
    });

    it('does not charge a prediction the provider reports as failed on submission', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-failed', status: 'failed', error: 'NSFW rejected' }),
      );

      await expect(
        runner.runAsync('org1', 'user-1', {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
        }),
      ).rejects.toThrow('NSFW rejected');

      expect(mockBudget.recordSpend).not.toHaveBeenCalled();
      expect(mockAiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(mockLifecycle.failJob).toHaveBeenCalled();
    });

    it('calls the community predictions URL with the model-resolved version', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-2', status: 'starting' }),
      );

      const result = await runner.runAsync(
        'org1',
        '',
        {
          modelId: 'arielreplicate/robust_video_matting',
          input: { prompt: 'cat' },
          operation: 'video',
          folderId: 'folder-1',
        },
        { creditType: 'ai_videos' },
      );

      expect(result).toEqual({ jobId: 'job-1' });
      const url = mockSafeFetch.mock.calls[0][0];
      expect(url).toBe('https://api.replicate.com/v1/predictions');
      const init = mockSafeFetch.mock.calls[0][1] as RequestInit;
      const body = JSON.parse(init.body as string);
      expect(body.version).toBe('community-version');
    });

    it('KAN-1622: resolves the version from the allowlisted model instead of a caller-supplied hash', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-foreign', status: 'starting' }),
      );
      mockCatalog.getModel.mockResolvedValue({ versionId: 'musicgen-latest-version' });

      // `as any` on purpose: the runner signature no longer accepts a versionId.
      // This pins the runtime guard for legacy/untyped callers that still send one.
      await runner.runAsync('org1', '', {
        modelId: 'meta/musicgen',
        versionId: 'foreign-expensive-model-hash',
        input: { prompt: 'lofi' },
        operation: 'audio',
      } as any);

      // The version that reaches Replicate must be the one the allowlisted
      // model resolves to — never the caller's.
      expect(mockCatalog.getModel).toHaveBeenCalledWith('meta', 'musicgen', 'org1');
      const body = JSON.parse(mockSafeFetch.mock.calls[0][1].body as string);
      expect(body.version).toBe('musicgen-latest-version');
      expect(body.version).not.toBe('foreign-expensive-model-hash');

      // …and the recorded job (model + estimate) must describe what ran.
      const jobArg = mockLifecycle.createPendingJob.mock.calls[0][0];
      expect(jobArg.model).toBe('meta/musicgen');
      expect(jobArg.costUsd).toBeUndefined();
      expect(mockAiSettings.updateMediaJob).toHaveBeenCalledWith('org1', 'job-1', {
        costUsd: estimateBillableCost('meta/musicgen', { prompt: 'lofi' }, 'audio'),
      });
    });

    it('truncates over-long riffusion prompts (77-token CLIP cap) before posting', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-3', status: 'starting' }),
      );

      const longPrompt = 'x'.repeat(400);
      await runner.runAsync('org1', '', {
        modelId: 'riffusion/riffusion',
        input: { prompt_a: longPrompt, prompt_b: 'short', denoising: 0.75 },
        operation: 'audio',
      });

      const init = mockSafeFetch.mock.calls[0][1] as RequestInit;
      const body = JSON.parse(init.body as string);
      expect(body.input.prompt_a).toBe('x'.repeat(300));
      expect(body.input.prompt_b).toBe('short');
      expect(body.input.denoising).toBe(0.75);
    });

    it('truncates over-long veo prompts (1024-char cap) before posting', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-veo', status: 'starting' }),
      );

      const longPrompt = 'x'.repeat(1500);
      await runner.runAsync('org1', '', {
        modelId: 'google/veo-3.1',
        input: { prompt: longPrompt, aspect_ratio: '16:9' },
        operation: 'video',
      });

      const init = mockSafeFetch.mock.calls[0][1] as RequestInit;
      const body = JSON.parse(init.body as string);
      expect(body.input.prompt).toBe('x'.repeat(1024));
      expect(body.input.aspect_ratio).toBe('16:9');
    });

    it('throws ProviderUpstreamError with the verbatim upstream detail on a create-time 422', async () => {
      // Was: plain `Error("Replicate run failed: …")` — masked as a 500 by the
      // route catch-all instead of the 502 envelope naming Replicate.
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ detail: 'input.prompt: too long' }, 422),
      );

      const err = await runner
        .runAsync('org1', '', {
          modelId: 'google/veo-3.1',
          input: { prompt: 'cat' },
          operation: 'video',
        })
        .catch((e) => e);

      expect(err).toBeInstanceOf(ProviderUpstreamError);
      expect(err.kind).toBe('invalid_request');
      expect(err.message).toContain('Replicate');
      expect(err.message).toContain('input.prompt: too long');
    });

    it('throws BadRequestException when a community model is missing a version', async () => {
      mockCatalog.getModel.mockResolvedValue({ versionId: '' });
      mockSafeFetch.mockResolvedValue(jsonResponse({}));

      await expect(
        runner.runAsync(
          'org1',
          '',
          {
            modelId: 'arielreplicate/robust_video_matting',
            input: { prompt: 'cat' },
            operation: 'video',
          },
          { creditType: 'ai_videos' },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('1.5: rejects an off-allowlist modelId with BadRequestException (no provider call)', async () => {
      await expect(
        runner.runAsync(
          'org1',
          '',
          {
            modelId: 'attacker/expensive-model',
            input: { prompt: 'cat' },
            operation: 'video',
          },
          { creditType: 'ai_videos' },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mockSafeFetch).not.toHaveBeenCalled();
      expect(mockLifecycle.createPendingJob).not.toHaveBeenCalled();
    });

    it('fails the job row instead of orphaning it when the provider call throws', async () => {
      // The job row is created before the provider call; a throw there (402
      // billing, upstream outage, timeout) must not leave it 'pending' with
      // no pending:// ref — the poller skips those and the frontend polls a
      // job that can never resolve.
      mockSafeFetch.mockRejectedValue(new Error('Replicate run failed: Insufficient credit'));

      await expect(
        runner.runAsync(
          'org1',
          '',
          {
            modelId: 'bytedance/seedance-1-pro',
            input: { prompt: 'cat' },
            operation: 'video',
          },
          { creditType: 'ai_videos' },
        ),
      ).rejects.toThrow('Insufficient credit');

      expect(mockLifecycle.failJob).toHaveBeenCalledWith(
        { id: 'job-1' },
        expect.stringContaining('Insufficient credit'),
      );
      expect(mockLifecycle.attachProviderJob).not.toHaveBeenCalled();
    });

    it('creates a pending job with metadata', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-3', status: 'starting' }),
      );

      await runner.runAsync(
        'org1',        '',
        {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'cat' },
          operation: 'image',
          folderId: 'folder-1',
        },
        { creditType: 'ai_images' },
      );

      expect(mockLifecycle.createPendingJob).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org1',
          provider: 'replicate',
          operation: 'image',
          model: 'black-forest-labs/flux-dev',
          folderId: 'folder-1',
          creditType: 'ai_images',
        }),
      );
    });

    it('stores the PROVIDER version on the job row, not the community model hash (prod regression cmvfpl5mr001xsyaew7n678pg)', async () => {
      mockSafeFetch.mockResolvedValue(
        jsonResponse({ id: 'pred-9', status: 'starting' }),
      );

      await runner.runAsync(
        'org1',
        '',
        {
          modelId: 'arielreplicate/robust_video_matting',
          input: { prompt: 'cat' },
          operation: 'video',
        },
        { creditType: 'ai_videos' },
      );

      // The lifecycle defaults a missing version to 'v1' — the kernel reads
      // this column as the PROVIDER version when polling (media/replicate@v1),
      // so a model hash here made community-model jobs unresolvable.
      const arg = mockLifecycle.createPendingJob.mock.calls[0][0];
      expect(arg.version ?? 'v1').toBe('v1');

      // …while the model's own (server-resolved) version reaches Replicate as
      // the dispatch version — never a version supplied with the request.
      const init = mockSafeFetch.mock.calls[0][1] as RequestInit;
      expect(JSON.parse(init.body as string).version).toBe('community-version');
    });
  });

  describe('model input contracts', () => {
    const runVideo = (modelId: string, input: Record<string, unknown>) =>
      runner.runAsync('org1', '', { modelId, input, operation: 'video' });

    beforeEach(() => {
      mockSafeFetch.mockResolvedValue(jsonResponse({ id: 'pred-video', status: 'starting' }));
    });

    it.each([
      ['google/veo-3.1', 4],
      ['google/veo-3.1', '6'],
      ['google/veo-3.1', 8],
      ['bytedance/seedance-1-pro', 5],
      ['bytedance/seedance-1-pro', '10'],
      ['kwaivgi/kling-v2.5-turbo-pro', 5],
      ['kwaivgi/kling-v2.5-turbo-pro', 10],
    ])('accepts %s duration %s before creating a job', async (modelId, duration) => {
      await runVideo(modelId, { prompt: 'cat', duration });
      expect(mockLifecycle.createPendingJob).toHaveBeenCalledTimes(1);
      expect(mockSafeFetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['google/veo-3.1', 5],
      ['bytedance/seedance-1-pro', 6],
      ['kwaivgi/kling-v2.5-turbo-pro', 2],
      ['minimax/video-01', 6],
    ])('rejects %s duration %s before job creation or provider access', async (modelId, duration) => {
      await expect(runVideo(modelId, { prompt: 'cat', duration })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mockLifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(mockCatalog.getReplicateKey).not.toHaveBeenCalled();
      expect(mockSafeFetch).not.toHaveBeenCalled();
    });

    it('does not fabricate an upstream duration for Video-01', async () => {
      await runVideo('minimax/video-01', { prompt: 'cat' });
      const body = JSON.parse(mockSafeFetch.mock.calls[0][1].body as string);
      expect(body.input).toEqual({ prompt: 'cat' });
      expect(body.input).not.toHaveProperty('duration');
    });

    it('rejects a legacy invalid Seedance media default before any job or provider fetch', async () => {
      await expect(
        runVideo('bytedance/seedance-1-pro', { prompt: 'cat', duration: 6 }),
      ).rejects.toThrow('duration must be 5 or 10 seconds');
      expect(mockLifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(mockSafeFetch).not.toHaveBeenCalled();
    });

    it('resolves a real reference_images array recursively and preserves item order', async () => {
      mockFileService.getFileById.mockImplementation(async (_orgId: string, fileId: string) => ({
        id: fileId,
        path: `uploads/${fileId}.png`,
        folderId: 'folder-1',
        organizationId: 'org1',
      }));
      mockStorage.resolveAdapterForFile.mockResolvedValue({
        adapter: {
          getFileUrl: vi.fn((path: string) => `https://public.example.com/${path}`),
        },
        configId: null,
      });

      await runVideo('google/veo-3.1', {
        prompt: 'cat',
        aspect_ratio: '16:9',
        duration: 8,
        reference_images: [{ fileId: 'one' }, { fileId: 'two' }, { fileId: 'three' }],
      });

      const body = JSON.parse(mockSafeFetch.mock.calls[0][1].body as string);
      expect(body.input.reference_images).toEqual([
        'https://public.example.com/uploads/one.png',
        'https://public.example.com/uploads/two.png',
        'https://public.example.com/uploads/three.png',
      ]);
      expect(mockFileService.getFileById).toHaveBeenCalledTimes(3);
    });

    it('enforces org ownership for every nested reference file before job creation', async () => {
      mockFileService.getFileById.mockImplementation(async (_orgId: string, fileId: string) => ({
        id: fileId,
        path: `uploads/${fileId}.png`,
        folderId: 'folder-1',
        organizationId: fileId === 'foreign' ? 'org2' : 'org1',
      }));

      await expect(
        runVideo('google/veo-3.1', {
          prompt: 'cat',
          aspect_ratio: '16:9',
          duration: 8,
          reference_images: [{ fileId: 'mine' }, { fileId: 'foreign' }],
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockLifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(mockSafeFetch).not.toHaveBeenCalled();
    });

    it.each([
      ['a scalar', 'https://cdn.example.com/one.png'],
      ['four items', ['1', '2', '3', '4']],
    ])('rejects %s reference_images input', async (_label, references) => {
      await expect(
        runVideo('google/veo-3.1', {
          prompt: 'cat',
          aspect_ratio: '16:9',
          duration: 8,
          reference_images: references,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockLifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(mockSafeFetch).not.toHaveBeenCalled();
    });

    it.each([
      ['9:16', 8],
      ['16:9', 6],
    ])('rejects reference mode with aspect %s and duration %s', async (aspect, duration) => {
      await expect(
        runVideo('google/veo-3.1', {
          prompt: 'cat',
          aspect_ratio: aspect,
          duration,
          reference_images: ['https://cdn.example.com/one.png'],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockLifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(mockSafeFetch).not.toHaveBeenCalled();
    });

    it('rejects a last-frame transition combined with references instead of silently ignoring it', async () => {
      await expect(
        runVideo('google/veo-3.1', {
          prompt: 'cat',
          aspect_ratio: '16:9',
          duration: 8,
          reference_images: ['https://cdn.example.com/one.png'],
          last_frame: 'https://cdn.example.com/last.png',
        }),
      ).rejects.toThrow('cannot be combined');
      expect(mockLifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(mockSafeFetch).not.toHaveBeenCalled();
    });

    it.each([[], null])('treats empty/null references as unset (%s)', async (references) => {
      await runVideo('google/veo-3.1', {
        prompt: 'cat',
        aspect_ratio: '9:16',
        duration: 6,
        reference_images: references,
      });
      const body = JSON.parse(mockSafeFetch.mock.calls[0][1].body as string);
      expect(body.input).not.toHaveProperty('reference_images');
      expect(body.input.aspect_ratio).toBe('9:16');
      expect(body.input.duration).toBe(6);
    });
  });

  describe('runMerge', () => {
    const params = {
      clips: [{ fileId: 'file-1', trimStart: 0, trimEnd: 1000 }],
      transitions: [{ type: 'fade', duration: 250 }],
      folderId: 'folder-1',
    };

    it('creates a chargeable video_export job and enqueues the merge', async () => {
      mockResolveClipsToFiles.mockResolvedValue([
        { path: '/tmp/raw_0.mp4', trimStart: 0, trimEnd: 1000 },
      ]);

      const result = await runner.runMerge('org1', 'user1', params);

      expect(mockLifecycle.createPendingJob).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org1',
          userId: 'user1',
          provider: 'replicate',
          operation: 'video',
          model: 'local/ffmpeg-merge',
          folderId: 'folder-1',
          creditType: 'video_export',
          costUsd: 0,
        }),
      );
      expect(mockResolveClipsToFiles).toHaveBeenCalledWith(
        params.clips,
        'org1',
        mockStorage,
        expect.any(Function),
        expect.stringContaining('job-1'),
      );
      expect(mockVideoRender.enqueueMerge).toHaveBeenCalledWith(
        'org1',
        { id: 'job-1' },
        [{ trimStart: 0, trimEnd: 1000 }],
        params.transitions,
        'folder-1',
      );
      expect(result).toEqual({ jobId: 'merge-job-1' });
    });

    it('fails the pending job and does not enqueue when clip resolution fails', async () => {
      mockResolveClipsToFiles.mockRejectedValue(
        new Error('At least one clip is required'),
      );

      await expect(runner.runMerge('org1', 'user1', params)).rejects.toThrow(
        'At least one clip is required',
      );

      expect(mockLifecycle.failJob).toHaveBeenCalledWith(
        { id: 'job-1' },
        'At least one clip is required',
      );
      expect(mockVideoRender.enqueueMerge).not.toHaveBeenCalled();
    });
  });

  describe('getJob', () => {
    const jobRow = (over: Record<string, unknown> = {}) => ({
      id: 'job-1',
      organizationId: 'org1',
      operation: 'video',
      status: 'failed',
      artifactUrl: null,
      error: 'NSFW content detected',
      ...over,
    });

    it('returns the real failure reason for a failed job', async () => {
      mockAiSettings.getMediaJobById.mockResolvedValue(jobRow());

      const result = await runner.getJob('org1', 'job-1');

      expect(result).toEqual({
        status: 'failed',
        result: null,
        error: 'NSFW content detected',
      });
    });

    it('returns the artifact urls and a null error for a completed job', async () => {
      mockAiSettings.getMediaJobById.mockResolvedValue(
        jobRow({ status: 'completed', artifactUrl: '/uploads/x.mp4', error: null }),
      );

      const result = await runner.getJob('org1', 'job-1');

      expect(result).toEqual({
        status: 'completed',
        result: {
          kind: 'video',
          urls: ['/uploads/x.mp4'],
          fileId: null,
          fileType: null,
          metadata: null,
        },
        error: null,
      });
    });

    it('returns canonical playback metadata without internal provider fields', async () => {
      mockAiSettings.getMediaJobById.mockResolvedValue(
        jobRow({ status: 'completed', artifactUrl: '/uploads/x.mp4', error: null }),
      );
      mockFileService.getFileByPath.mockResolvedValue({
        id: 'file-9',
        type: 'video',
        path: '/uploads/x.mp4',
        metadata: {
          dimensions: { width: 720, height: 1280 },
          durationMs: 8000,
          mime: 'video/mp4',
          prompt: 'private prompt',
          provider: 'internal provider detail',
        },
      });

      const result = await runner.getJob('org1', 'job-1');

      expect(mockFileService.getFileByPath).toHaveBeenCalledWith('org1', '/uploads/x.mp4');
      expect(result.result).toEqual({
        kind: 'video',
        urls: ['/uploads/x.mp4'],
        fileId: 'file-9',
        fileType: 'video',
        metadata: {
          dimensions: { width: 720, height: 1280 },
          durationMs: 8000,
          mime: 'video/mp4',
        },
      });
    });

    it('KAN-2579: returns the stored transcript text and segments for a completed STT job', async () => {
      mockAiSettings.getMediaJobById.mockResolvedValue(
        jobRow({
          status: 'completed',
          operation: 'stt',
          artifactUrl: '/uploads/org1/transcript.txt',
          error: null,
        }),
      );
      mockFileService.getFileByPath.mockResolvedValue({
        id: 'file-t',
        type: 'document',
        path: '/uploads/org1/transcript.txt',
        folderId: 'folder-docs',
        storageProviderId: null,
        metadata: {
          mime: 'text/plain',
          segments: [{ text: 'hello world', start: 0, end: 1.5 }],
        },
      });
      mockStorage.resolveAdapterForFile.mockResolvedValue({
        adapter: {
          readFile: vi.fn().mockResolvedValue(Buffer.from('hello world', 'utf-8')),
        },
        configId: null,
      });

      const result = await runner.getJob('org1', 'job-1');

      expect(mockAiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(result).toEqual({
        status: 'completed',
        result: {
          kind: 'text',
          urls: [],
          text: 'hello world',
          segments: [{ text: 'hello world', start: 0, end: 1.5 }],
          fileId: 'file-t',
          fileType: 'document',
          metadata: { mime: 'text/plain' },
        },
        error: null,
      });
    });

    it('KAN-2579: surfaces an explicit error when a completed STT transcript file is missing', async () => {
      mockAiSettings.getMediaJobById.mockResolvedValue(
        jobRow({
          status: 'completed',
          operation: 'stt',
          artifactUrl: '/uploads/org1/transcript.txt',
          error: null,
        }),
      );
      mockFileService.getFileByPath.mockResolvedValue(null);

      const result = await runner.getJob('org1', 'job-1');

      expect(result.status).toBe('completed');
      expect(result.result).toEqual({
        kind: 'text',
        urls: [],
        text: undefined,
        fileId: null,
        fileType: null,
        metadata: null,
      });
      expect(result.error).toBe('Transcript could not be loaded. Please try again.');
      expect(result.errorCode).toBe('transcript_unavailable');
    });

    it('KAN-2579: surfaces an explicit error when reading a completed STT transcript fails', async () => {
      mockAiSettings.getMediaJobById.mockResolvedValue(
        jobRow({
          status: 'completed',
          operation: 'stt',
          artifactUrl: '/uploads/org1/transcript.txt',
          error: null,
        }),
      );
      mockFileService.getFileByPath.mockResolvedValue({
        id: 'file-t',
        type: 'document',
        path: '/uploads/org1/transcript.txt',
        folderId: 'folder-docs',
        storageProviderId: null,
        metadata: { mime: 'text/plain' },
      });
      mockStorage.resolveAdapterForFile.mockResolvedValue({
        adapter: {
          readFile: vi.fn().mockRejectedValue(new Error('storage unavailable')),
        },
        configId: null,
      });

      const result = await runner.getJob('org1', 'job-1');

      expect(result.status).toBe('completed');
      expect(result.result?.kind).toBe('text');
      expect(result.result?.text).toBeUndefined();
      expect(result.error).toBe('Transcript could not be loaded. Please try again.');
      expect(result.errorCode).toBe('transcript_unavailable');
    });
  });

  describe('runMerge', () => {
    beforeEach(() => {
      mockResolveClipsToFiles.mockReset();
      mockResolveClipsToFiles.mockResolvedValue([]);
    });

    afterEach(() => {
      fs.rmSync(renderWorkDir('job-1'), { recursive: true, force: true });
    });

    it('passes the File folder through so the clip reads from its own storage provider', async () => {
      await runner.runMerge('org1', 'user1', {
        clips: [{ fileId: 'file-1' }],
        transitions: [],
      });

      const resolveFileId = mockResolveClipsToFiles.mock.calls[0][3];
      await expect(resolveFileId('file-1')).resolves.toEqual({
        path: 'uploads/file.png',
        folderId: 'folder-1',
        storageProviderId: null,
        fileSize: 1234,
      });
    });

    it('keeps org ownership checks when resolving a File', async () => {
      mockFileService.getFileById.mockResolvedValue({
        id: 'file-2',
        path: 'uploads/other.png',
        folderId: 'folder-2',
        organizationId: 'org-other',
      });

      await runner.runMerge('org1', 'user1', {
        clips: [{ fileId: 'file-2' }],
        transitions: [],
      });

      const resolveFileId = mockResolveClipsToFiles.mock.calls[0][3];
      await expect(resolveFileId('file-2')).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
