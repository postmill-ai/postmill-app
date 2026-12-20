import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Logger, NotFoundException } from '@nestjs/common';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/posts/posts.repository', () => ({
  PostsRepository: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/analytics/analytics.repository', () => ({
  AnalyticsRepository: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service', () => ({
  IntegrationService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/file/file.service', () => ({
  FileService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/short-linking/short.link.service', () => ({
  ShortLinkService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/openai/openai.service', () => ({
  OpenaiService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service', () => ({
  StorageService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/integrations/refresh.integration.service', () => ({
  RefreshIntegrationService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: vi.fn() },
  isInngestEnabled: vi.fn().mockReturnValue(true),
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/rag.service', () => ({
  RagService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
}));

vi.mock('@sentry/nestjs', () => ({
  metrics: { count: vi.fn() },
}));

vi.mock('sharp', () => ({
  default: vi.fn().mockReturnValue({
    jpeg: vi.fn().mockReturnValue({
      toBuffer: vi.fn().mockResolvedValue(Buffer.from('mock-jpeg-data')),
    }),
  }),
}));

vi.mock('@postmill-ai/helpers/utils/has.extension', () => ({
  hasExtension: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/read.or.fetch', () => ({
  readOrFetch: vi.fn(),
}));

// No DNS in unit tests: treat any https:// URL that is not a loopback literal
// as public (the real check is covered by webhook.url.validator.spec).
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/webhook.url.validator', () => ({
  isSafePublicHttpsUrl: vi.fn(
    async (u: unknown) =>
      typeof u === 'string' && u.startsWith('https://') && !u.includes('127.0.0.1'),
  ),
}));

import { PostsService } from './posts.service';
import { RefreshTokenError } from '@postmill-ai/nestjs-libraries/inngest/errors';
import { PostValidationException } from '@postmill-ai/nestjs-libraries/errors/post-validation.exception';
import { AnalyticsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/analytics/analytics.repository';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { hasExtension } from '@postmill-ai/helpers/utils/has.extension';
import { readOrFetch } from '@postmill-ai/helpers/utils/read.or.fetch';
import {
  inngest,
  isInngestEnabled,
} from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { CreationMethod, Prisma, State } from '@prisma/client';
import dayjs from 'dayjs';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { getVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';

describe('PostsService.enrichPostsWithLatestStats', () => {
  let service: PostsService;
  let analyticsRepository: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();

    analyticsRepository = {
      getLatestPostSnapshots: vi.fn().mockResolvedValue([]),
    };

    service = new PostsService(
      {} as any,
      analyticsRepository as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  const publishedPost = (overrides: Record<string, any> = {}) => ({
    id: 'post-1',
    state: 'PUBLISHED',
    releaseId: 'release-abc',
    lastViews: null,
    lastLikes: null,
    lastComments: null,
    integration: { providerIdentifier: 'youtube' },
    ...overrides,
  });

  it('backfills lastViews/lastLikes/lastComments from snapshots', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([
      { postId: 'post-1', metric: 'views', value: 150 },
      { postId: 'post-1', metric: 'likes', value: 25 },
      { postId: 'post-1', metric: 'comments', value: 7 },
    ]);

    const posts = [publishedPost()];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(posts[0].lastViews).toBe(150);
    expect(posts[0].lastLikes).toBe(25);
    expect(posts[0].lastComments).toBe(7);
  });

  it('backfills Mastodon lastLikes from the favorites snapshot', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([
      { postId: 'post-1', metric: 'favorites', value: 10 },
      { postId: 'post-1', metric: 'replies', value: 2 },
    ]);

    const posts = [
      publishedPost({ integration: { providerIdentifier: 'mastodon' } }),
    ];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(analyticsRepository.getLatestPostSnapshots).toHaveBeenCalledWith(
      'org-1',
      ['post-1'],
      expect.arrayContaining(['favorites', 'reactions', 'replies'])
    );
    expect(posts[0].lastLikes).toBe(10);
    expect(posts[0].lastComments).toBe(2);
  });

  it('backfills reactions and replies snapshots as likes and comments', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([
      { postId: 'post-1', metric: 'reactions', value: 9 },
      { postId: 'post-1', metric: 'replies', value: 4 },
    ]);

    const posts = [publishedPost({ integration: { providerIdentifier: 'misskey' } })];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(posts[0].lastLikes).toBe(9);
    expect(posts[0].lastComments).toBe(4);
  });

  it('only takes the latest snapshot per metric (first seen = latest by desc date)', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([
      { postId: 'post-1', metric: 'views', value: 150 },
      { postId: 'post-1', metric: 'views', value: 100 },
    ]);

    const posts = [publishedPost()];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(posts[0].lastViews).toBe(150);
  });

  it('does not change post when no snapshot exists', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([]);

    const posts = [publishedPost()];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(posts[0].lastViews).toBeNull();
    expect(posts[0].lastLikes).toBeNull();
    expect(posts[0].lastComments).toBeNull();
  });

  it('skips posts where lastViews/lastLikes/lastComments already have values', async () => {
    const posts = [publishedPost({ lastViews: 10, lastLikes: 2, lastComments: 1 })];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(analyticsRepository.getLatestPostSnapshots).not.toHaveBeenCalled();
  });

  it('skips non-PUBLISHED posts', async () => {
    const posts = [publishedPost({ state: 'DRAFT' })];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(analyticsRepository.getLatestPostSnapshots).not.toHaveBeenCalled();
  });

  it('skips posts with releaseId === "missing"', async () => {
    const posts = [publishedPost({ releaseId: 'missing' })];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(analyticsRepository.getLatestPostSnapshots).not.toHaveBeenCalled();
  });

  it('skips posts with null releaseId', async () => {
    const posts = [publishedPost({ releaseId: null })];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(analyticsRepository.getLatestPostSnapshots).not.toHaveBeenCalled();
  });

  it('never throws on snapshot query failure', async () => {
    analyticsRepository.getLatestPostSnapshots.mockRejectedValue(new Error('DB down'));

    const posts = [publishedPost()];
    await expect(
      service.enrichPostsWithLatestStats('org-1', posts)
    ).resolves.toBeUndefined();

    expect(posts[0].lastViews).toBeNull();
  });

  it('respects disableXAnalytics for X posts', async () => {
    const prev = process.env.DISABLE_X_ANALYTICS;
    process.env.DISABLE_X_ANALYTICS = 'true';

    const posts = [publishedPost({ integration: { providerIdentifier: 'x' } })];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(analyticsRepository.getLatestPostSnapshots).not.toHaveBeenCalled();

    process.env.DISABLE_X_ANALYTICS = prev;
  });

  it('enriches X posts when disableXAnalytics is not set', async () => {
    const prev = process.env.DISABLE_X_ANALYTICS;
    delete process.env.DISABLE_X_ANALYTICS;

    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([
      { postId: 'post-1', metric: 'likes', value: 50 },
    ]);

    const posts = [publishedPost({ integration: { providerIdentifier: 'x' } })];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(posts[0].lastLikes).toBe(50);

    process.env.DISABLE_X_ANALYTICS = prev;
  });

  it('does nothing for empty posts array', async () => {
    await service.enrichPostsWithLatestStats('org-1', []);
    expect(analyticsRepository.getLatestPostSnapshots).not.toHaveBeenCalled();
  });

  // ── M4: Live-fallback tier for posts missing metrics after snapshot pass ──

  it('calls checkPostAnalytics for posts with no snapshot metrics (live fallback)', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([]);
    // Real AnalyticsData shape ({ label, data: [{ total, date }] }); provider 'youtube'
    // maps labels Views/Likes -> canonical views/likes via PROVIDER_METRIC_MAP.
    const checkSpy = vi.spyOn(service as any, 'checkPostAnalytics').mockResolvedValue([
      { label: 'Views', data: [{ total: '200', date: '2026-06-09' }] },
      { label: 'Likes', data: [{ total: '30', date: '2026-06-09' }] },
    ]);

    const posts = [publishedPost()];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(checkSpy).toHaveBeenCalledWith('org-1', 'post-1', 30);
    expect(posts[0].lastViews).toBe(200);
    expect(posts[0].lastLikes).toBe(30);
    checkSpy.mockRestore();
  });

  it('maps Mastodon Favourites to lastLikes in the live fallback', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([]);
    const checkSpy = vi.spyOn(service as any, 'checkPostAnalytics').mockResolvedValue([
      { label: 'Favourites', data: [{ total: '10', date: '2026-06-09' }] },
      { label: 'Replies', data: [{ total: '2', date: '2026-06-09' }] },
    ]);

    const posts = [
      publishedPost({ integration: { providerIdentifier: 'mastodon' } }),
    ];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(posts[0].lastLikes).toBe(10);
    expect(posts[0].lastComments).toBe(2);
    checkSpy.mockRestore();
  });

  it('maps reactions to lastLikes in the live fallback', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([]);
    const checkSpy = vi.spyOn(service as any, 'checkPostAnalytics').mockResolvedValue([
      { label: 'Reactions', data: [{ total: '12', date: '2026-06-09' }] },
    ]);

    const posts = [
      publishedPost({ integration: { providerIdentifier: 'facebook' } }),
    ];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(posts[0].lastLikes).toBe(12);
    checkSpy.mockRestore();
  });

  it('picks the latest data point per metric in the live fallback', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([]);
    const checkSpy = vi.spyOn(service as any, 'checkPostAnalytics').mockResolvedValue([
      {
        label: 'Views',
        data: [
          { total: '100', date: '2026-06-07' },
          { total: '250', date: '2026-06-09' },
          { total: '180', date: '2026-06-08' },
        ],
      },
    ]);

    const posts = [publishedPost()];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(posts[0].lastViews).toBe(250);
    checkSpy.mockRestore();
  });

  it('ignores unmappable labels and non-numeric totals in the live fallback', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([]);
    const checkSpy = vi.spyOn(service as any, 'checkPostAnalytics').mockResolvedValue([
      { label: 'Some Unknown Metric', data: [{ total: '999', date: '2026-06-09' }] },
      { label: 'Views', data: [{ total: 'not-a-number', date: '2026-06-09' }] },
    ]);

    const posts = [publishedPost()];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(posts[0].lastViews).toBeNull();
    checkSpy.mockRestore();
  });

  it('does not call live fallback when snapshot metrics are present', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([
      { postId: 'post-1', metric: 'views', value: 150 },
      { postId: 'post-1', metric: 'likes', value: 25 },
    ]);
    const checkSpy = vi.spyOn(service as any, 'checkPostAnalytics').mockResolvedValue([]);

    const posts = [publishedPost()];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(checkSpy).not.toHaveBeenCalled();
    checkSpy.mockRestore();
  });

  it('does not call live fallback when Mastodon snapshots resolved favourites and replies', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([
      { postId: 'post-1', metric: 'favorites', value: 10 },
      { postId: 'post-1', metric: 'replies', value: 2 },
    ]);
    const checkSpy = vi.spyOn(service as any, 'checkPostAnalytics').mockResolvedValue([]);

    const posts = [
      publishedPost({ integration: { providerIdentifier: 'mastodon' } }),
    ];
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(posts[0].lastLikes).toBe(10);
    expect(posts[0].lastComments).toBe(2);
    expect(checkSpy).not.toHaveBeenCalled();
    checkSpy.mockRestore();
  });

  it('skips live fallback for posts that have any snapshot metric (not fully missing)', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([
      { postId: 'post-1', metric: 'views', value: 100 },
    ]);
    const checkSpy = vi.spyOn(service as any, 'checkPostAnalytics').mockResolvedValue([]);

    const posts = [publishedPost()];
    await service.enrichPostsWithLatestStats('org-1', posts);

    // views came from snapshot; post has a metric present so live fallback is skipped
    expect(posts[0].lastViews).toBe(100);
    expect(checkSpy).not.toHaveBeenCalled();
    checkSpy.mockRestore();
  });

  it('caps live fallback fan-out at 10 posts', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([]);
    const checkSpy = vi.spyOn(service as any, 'checkPostAnalytics').mockResolvedValue([]);

    const posts = Array.from({ length: 15 }, (_, i) => publishedPost({ id: `post-${i + 10}` }));
    await service.enrichPostsWithLatestStats('org-1', posts);

    expect(checkSpy).toHaveBeenCalledTimes(10);
    checkSpy.mockRestore();
  });

  it('does not reject batch when a single live fallback throws', async () => {
    analyticsRepository.getLatestPostSnapshots.mockResolvedValue([]);
    let callCount = 0;
    const checkSpy = vi.spyOn(service as any, 'checkPostAnalytics').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) throw new Error('API down');
      return [{ label: 'Views', data: [{ total: '50', date: '2026-06-09' }] }];
    });

    const posts = [
      publishedPost({ id: 'post-fail' }),
      publishedPost({ id: 'post-ok' }),
    ];
    await expect(service.enrichPostsWithLatestStats('org-1', posts)).resolves.toBeUndefined();
    // The second post should still get enriched
    expect(posts[1].lastViews).toBe(50);
    checkSpy.mockRestore();
  });
});

describe('PostsService analytics cache and failure backoff (KAN-2784)', () => {
  let store: Map<string, string>;
  let postAnalytics: ReturnType<typeof vi.fn>;
  let service: PostsService;

  const buildService = (
    postAnalyticsImpl: (...args: any[]) => Promise<any>
  ) => {
    postAnalytics = vi.fn(postAnalyticsImpl);
    const postRepository = {
      getPostById: vi.fn(async (_postId: string, _orgId: string) => ({
        id: _postId,
        releaseId: `release-${_postId}`,
        parentPostId: null,
        integration: {
          id: 'int-1',
          organizationId: 'org-1',
          providerIdentifier: 'youtube',
          providerVersion: 'v1',
          providerConfigId: null,
          internalId: 'external-1',
          token: 'token',
          tokenExpiration: null,
        },
      })),
    };
    const analyticsRepository = {
      getLatestPostSnapshots: vi.fn().mockResolvedValue([]),
    };
    const integrationManager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue({
        postAnalytics,
        refreshWait: false,
      }),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      mergeExternalInstanceDetails: vi.fn((_integration: any, details: any) => details),
    };
    service = new PostsService(
      postRepository as any,
      analyticsRepository as any,
      integrationManager as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
  };

  const calendarPost = (id: string) => ({
    id,
    state: 'PUBLISHED',
    releaseId: `release-${id}`,
    lastViews: null,
    lastLikes: null,
    lastComments: null,
    integration: { providerIdentifier: 'youtube' },
  });

  const liveRows = [
    { label: 'Views', data: [{ total: '200', date: '2026-06-09' }] },
    { label: 'Likes', data: [{ total: '30', date: '2026-06-09' }] },
  ];

  beforeEach(() => {
    store = new Map();
    (ioRedis.get as any).mockImplementation(async (key: string) =>
      store.get(key) ?? null
    );
    (ioRedis.set as any).mockImplementation(
      async (key: string, value: string) => {
        store.set(key, value);
        return 'OK';
      }
    );
    (ioRedis.del as any).mockImplementation(async (key: string) =>
      store.delete(key) ? 1 : 0
    );
  });

  afterEach(() => {
    (ioRedis.get as any).mockReset();
    (ioRedis.set as any).mockReset();
    (ioRedis.del as any).mockReset();
  });

  it('makes one provider call per post across two calendar loads', async () => {
    buildService(async () => liveRows);
    const first = [calendarPost('post-1'), calendarPost('post-2')];
    const second = [calendarPost('post-1'), calendarPost('post-2')];

    await service.enrichPostsWithLatestStats('org-1', first);
    await service.enrichPostsWithLatestStats('org-1', second);

    expect(postAnalytics).toHaveBeenCalledTimes(2);
    expect(first.map((p) => p.lastViews)).toEqual([200, 200]);
    expect(second.map((p) => p.lastViews)).toEqual([200, 200]);
    expect(store.get('integration:org-1:post-1:30')).toBe(
      JSON.stringify(liveRows)
    );
    expect(store.get('integration:org-1:post-2:30')).toBe(
      JSON.stringify(liveRows)
    );
    for (const key of store.keys()) {
      expect(key).not.toMatch(/\d{10,}/);
    }
  });

  it('caches an empty provider result so calendar reloads do not re-call it', async () => {
    buildService(async () => []);

    await service.enrichPostsWithLatestStats('org-1', [calendarPost('post-1')]);
    await service.enrichPostsWithLatestStats('org-1', [calendarPost('post-1')]);

    expect(postAnalytics).toHaveBeenCalledTimes(1);
    expect(store.get('integration:org-1:post-1:30')).toBe('[]');
  });

  it('does not retry a provider error until the failure marker expires', async () => {
    buildService(async () => {
      throw new Error('provider unavailable');
    });

    await expect(service.checkPostAnalytics('org-1', 'post-1', 30)).resolves.toEqual([]);
    expect(
      store.get('integration-failed:org-1:post-1:30')
    ).toBe('1');
    expect(store.has('integration:org-1:post-1:30')).toBe(false);
    const failureSet = (ioRedis.set as any).mock.calls.find(
      ([key]: [string]) => key === 'integration-failed:org-1:post-1:30'
    );
    expect(failureSet?.[2]).toBe('EX');
    expect(failureSet?.[3]).toBeGreaterThan(0);
    expect(failureSet?.[3]).toBeLessThanOrEqual(600);

    await expect(service.checkPostAnalytics('org-1', 'post-1', 30)).resolves.toEqual([]);
    expect(postAnalytics).toHaveBeenCalledTimes(1);

    // Simulate the short failure marker expiring.
    store.delete('integration-failed:org-1:post-1:30');
    postAnalytics.mockResolvedValueOnce(liveRows);
    await expect(service.checkPostAnalytics('org-1', 'post-1', 30)).resolves.toEqual(liveRows);
    expect(postAnalytics).toHaveBeenCalledTimes(2);
    expect(store.has('integration-failed:org-1:post-1:30')).toBe(false);
    expect(store.get('integration:org-1:post-1:30')).toBe(
      JSON.stringify(liveRows)
    );
  });

  it('does not retry a failing calendar fallback across loads', async () => {
    buildService(async () => {
      throw new Error('provider unavailable');
    });

    await service.enrichPostsWithLatestStats('org-1', [calendarPost('post-1')]);
    await service.enrichPostsWithLatestStats('org-1', [calendarPost('post-1')]);

    expect(postAnalytics).toHaveBeenCalledTimes(1);
    expect(store.get('integration-failed:org-1:post-1:30')).toBe('1');
  });
});

describe('PostsService.updateMedia', () => {
  let service: PostsService;
  let storageServiceMock: { getLocalAdapterForOrg: ReturnType<typeof vi.fn> };
  let postRepositoryMock: { updateImages: ReturnType<typeof vi.fn> };
  let fileServiceMock: {
    getFileById: ReturnType<typeof vi.fn>;
    getFileByPath: ReturnType<typeof vi.fn>;
  };
  let mockAdapter: { uploadFile: ReturnType<typeof vi.fn> };
  let uploadRoot: string;

  const pngImageItem = (overrides: Record<string, any> = {}) => ({
    path: '/local/images/test.png',
    ...overrides,
  });

  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();

    uploadRoot = realpathSync(
      mkdtempSync(join(tmpdir(), 'postmill-posts-media-'))
    );
    mkdirSync(join(uploadRoot, 'local', 'images'), { recursive: true });
    mkdirSync(join(uploadRoot, 'uploads'), { recursive: true });
    writeFileSync(join(uploadRoot, 'local', 'images', 'test.png'), 'png');
    writeFileSync(join(uploadRoot, 'uploads', 'test.jpg'), 'jpg');

    mockAdapter = {
      uploadFile: vi.fn().mockResolvedValue({
        path: '/uploads/test.jpg',
        originalname: 'test.jpg',
      }),
    };

    storageServiceMock = {
      getLocalAdapterForOrg: vi.fn().mockResolvedValue(mockAdapter),
    };

    postRepositoryMock = {
      updateImages: vi.fn().mockResolvedValue(undefined),
    };

    fileServiceMock = {
      getFileById: vi.fn().mockResolvedValue(null),
      getFileByPath: vi.fn().mockResolvedValue(null),
    };

    process.env.UPLOAD_DIRECTORY = uploadRoot;
    process.env.FRONTEND_URL = 'http://localhost:4200';
    process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY = 'static';

    vi.mocked(hasExtension).mockReturnValue(true);
    vi.mocked(readOrFetch).mockResolvedValue(Buffer.from('mock-png-data'));

    service = new PostsService(
      postRepositoryMock as any,
      {} as any,
      {} as any,
      {} as any,
      fileServiceMock as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      storageServiceMock as any,
    );
  });

  afterEach(() => {
    delete process.env.UPLOAD_DIRECTORY;
    delete process.env.FRONTEND_URL;
    delete process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY;
    rmSync(uploadRoot, { recursive: true, force: true });
  });

  it('calls getLocalAdapterForOrg when orgId is provided and convertToJPEG is true for a PNG image', async () => {
    fileServiceMock.getFileByPath.mockResolvedValue({
      id: 'file-1',
      path: '/local/images/test.png',
    });
    const imagesList = [pngImageItem()];

    await service.updateMedia('post-123', imagesList, true, 'org-42');

    expect(storageServiceMock.getLocalAdapterForOrg).toHaveBeenCalledWith('org-42', true);
    expect(mockAdapter.uploadFile).toHaveBeenCalled();
    expect(postRepositoryMock.updateImages).toHaveBeenCalled();
  });

  it('does not call getLocalAdapterForOrg when convertToJPEG is false', async () => {
    fileServiceMock.getFileByPath.mockResolvedValue({
      id: 'file-1',
      path: '/local/images/test.png',
    });
    const imagesList = [pngImageItem()];

    await service.updateMedia('post-123', imagesList, false, 'org-42');

    expect(storageServiceMock.getLocalAdapterForOrg).not.toHaveBeenCalled();
  });

  it('never reads a stored traversal path', async () => {
    const imagesList = [{ id: 'file-1', path: '/../../etc/passwd.png' }];

    const result = await service.updateMedia(
      'post-123',
      imagesList,
      true,
      'org-42'
    );

    expect(readOrFetch).not.toHaveBeenCalled();
    expect(mockAdapter.uploadFile).not.toHaveBeenCalled();
    expect(postRepositoryMock.updateImages).not.toHaveBeenCalled();
    expect(result).toBe(imagesList);
  });

  it('keeps a stored own-storage item whose File row is gone', async () => {
    fileServiceMock.getFileById.mockResolvedValue(null);
    fileServiceMock.getFileByPath.mockResolvedValue(null);
    const imagesList = [
      { id: 'gone', path: 'http://localhost:4200/uploads/org/a.png' },
    ];

    const result = await service.updateMedia(
      'post-123',
      imagesList,
      false,
      'org-42'
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject(imagesList[0]);
    expect(result[0].path).toBe('http://localhost:4200/uploads/org/a.png');
  });

  it('does not re-convert an item already converted to JPEG', async () => {
    writeFileSync(join(uploadRoot, 'local', 'images', 'test.jpeg'), 'jpeg');
    fileServiceMock.getFileById.mockResolvedValue({
      id: 'file-1',
      path: join(uploadRoot, 'local', 'images', 'test.png'),
    });
    vi.mocked(hasExtension).mockImplementation(
      (path, ...extensions) =>
        !!path &&
        extensions.some((extension) =>
          path.toLowerCase().endsWith(`.${extension.replace(/^\./, '')}`)
        )
    );

    const result = await service.updateMedia(
      'post-123',
      [{ id: 'file-1', path: '/local/images/test.jpeg' }],
      true,
      'org-42'
    );

    expect(mockAdapter.uploadFile).not.toHaveBeenCalled();
    expect(result[0].path).toBe(
      join(uploadRoot, 'local', 'images', 'test.jpeg')
    );
  });

  it('accepts an absolute http(s) URL even without a Media row', async () => {
    const result = await service.updateMedia(
      'post-123',
      [{ id: 'external', path: 'https://cdn.example.com/a.png' }],
      false,
      'org-42'
    );

    expect(result[0]).toMatchObject({
      path: 'https://cdn.example.com/a.png',
      url: 'https://cdn.example.com/a.png',
    });
  });
});

describe('PostsService Inngest dispatch', () => {
  let service: PostsService;
  let postRepositoryMock: {
    deletePost: ReturnType<typeof vi.fn>;
    getPostsByGroup: ReturnType<typeof vi.fn>;
  };
  let integrationManagerMock: {
    getSocialIntegrationUnchecked: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
    vi.mocked(inngest.send).mockResolvedValue(undefined);

    postRepositoryMock = {
      getPostsByGroup: vi.fn().mockResolvedValue([]),
      deletePost: vi.fn().mockResolvedValue({
        count: 1,
        post: { id: 'post-123' },
        posts: [{ id: 'post-123' }],
      }),
    };

    integrationManagerMock = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue({
        maxConcurrentJob: 3,
      }),
    };

    service = new PostsService(
      postRepositoryMock as any,
      {} as any,
      integrationManagerMock as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
  });

  it('deletePost emits post/cancel with the deleted post id', async () => {
    await service.deletePost('org-1', 'group-1');

    expect(postRepositoryMock.deletePost).toHaveBeenCalledWith('org-1', 'group-1');
    expect(inngest.send).toHaveBeenCalledWith({
      name: 'post/cancel',
      data: { postId: 'post-123' },
    });
  });

  it('deletePost reports success (error:false) when the soft-delete matched, even if inngest.send fails', async () => {
    vi.mocked(inngest.send).mockRejectedValue(new Error('Inngest down'));

    const result = await service.deletePost('org-1', 'group-1');

    expect(inngest.send).toHaveBeenCalled();
    expect(result).toEqual({ error: false });
  });

  it('deletePost reports error:true when no post matched the group', async () => {
    postRepositoryMock.deletePost.mockResolvedValue({ count: 0, post: null, posts: [] });

    const result = await service.deletePost('org-1', 'missing-group');

    expect(result).toEqual({ error: true });
  });

  it('deletePost emits one post/cancel per parent post in the group', async () => {
    postRepositoryMock.deletePost.mockResolvedValue({
      count: 3,
      post: { id: 'post-1' },
      posts: [{ id: 'post-1' }, { id: 'post-2' }, { id: 'post-3' }],
    });

    const result = await service.deletePost('org-1', 'group-1');

    expect(inngest.send).toHaveBeenCalledTimes(3);
    for (const postId of ['post-1', 'post-2', 'post-3']) {
      expect(inngest.send).toHaveBeenCalledWith({
        name: 'post/cancel',
        data: { postId },
      });
    }
    expect(result).toEqual({ error: false });
  });

  it('deletePost logs a warning when a cancel send fails and still cancels the rest', async () => {
    const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    postRepositoryMock.deletePost.mockResolvedValue({
      count: 2,
      post: { id: 'post-1' },
      posts: [{ id: 'post-1' }, { id: 'post-2' }],
    });
    vi.mocked(inngest.send)
      .mockRejectedValueOnce(new Error('Inngest down'))
      .mockResolvedValue(undefined);

    const result = await service.deletePost('org-1', 'group-1');

    expect(inngest.send).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('post-1')
    );
    expect(result).toEqual({ error: false });
    warnSpy.mockRestore();
  });

  it('startWorkflow emits post/publish with a unique-per-send id and current payload fields', async () => {
    await service.startWorkflow('youtube', 'post-456', 'org-2', 'QUEUE' as State);

    const publish = vi
      .mocked(inngest.send)
      .mock.calls.map((c) => c[0] as any)
      .find((e) => e.name === 'post/publish');

    expect(publish).toMatchObject({
      name: 'post/publish',
      data: {
        postId: 'post-456',
        organizationId: 'org-2',
        taskQueue: 'youtube',
        maxConcurrentJob: 3,
      },
    });
    // Unique-per-send id (no longer the constant `post_${postId}`).
    expect(publish.id).toMatch(/^post_post-456_/);
  });

  it('startWorkflow emits post/cancel before post/publish', async () => {
    await service.startWorkflow('linkedin', 'post-789', 'org-3', 'QUEUE' as State);

    expect(inngest.send).toHaveBeenCalledTimes(2);
    expect(vi.mocked(inngest.send).mock.calls[0][0]).toMatchObject({
      name: 'post/cancel',
      data: { postId: 'post-789' },
    });
    expect(vi.mocked(inngest.send).mock.calls[1][0]).toMatchObject({
      name: 'post/publish',
      data: { postId: 'post-789', taskQueue: 'linkedin', maxConcurrentJob: 3 },
    });
  });

  it('startWorkflow can skip the cancel when redispatching after resume', async () => {
    await service.startWorkflow(
      'linkedin',
      'post-789',
      'org-3',
      'QUEUE' as State,
      undefined,
      { cancelExisting: false }
    );

    expect(inngest.send).toHaveBeenCalledTimes(1);
    expect(vi.mocked(inngest.send).mock.calls[0][0]).toMatchObject({
      name: 'post/publish',
      data: { postId: 'post-789' },
    });
  });

  it('startWorkflow returns early for DRAFT state after sending cancel', async () => {
    await service.startWorkflow('youtube', 'post-draft', 'org-4', 'DRAFT' as State);

    expect(inngest.send).toHaveBeenCalledTimes(1);
    expect(inngest.send).toHaveBeenCalledWith({
      name: 'post/cancel',
      data: { postId: 'post-draft' },
    });
  });

  it('deletePost skips inngest.send when Inngest is disabled', async () => {
    vi.mocked(isInngestEnabled).mockReturnValue(false);

    await service.deletePost('org-1', 'group-1');

    expect(inngest.send).not.toHaveBeenCalled();
  });

  it('startWorkflow skips all events when Inngest is disabled', async () => {
    vi.mocked(isInngestEnabled).mockReturnValue(false);

    await service.startWorkflow('youtube', 'post-456', 'org-2', 'QUEUE' as State);

    expect(inngest.send).not.toHaveBeenCalled();
  });

  it('startWorkflow resolves taskQueue from providerIdentifier.split("-")[0]', async () => {
    integrationManagerMock.getSocialIntegrationUnchecked.mockReturnValue({
      maxConcurrentJob: 2,
    });

    await service.startWorkflow('linkedin-page', 'post-page', 'org-5', 'QUEUE' as State);

    expect(integrationManagerMock.getSocialIntegrationUnchecked).toHaveBeenCalledWith(
      'linkedin-page',
      undefined
    );
    expect(inngest.send).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'post/publish',
        data: expect.objectContaining({
          taskQueue: 'linkedin',
          maxConcurrentJob: 2,
        }),
      })
    );
  });

  it('startWorkflow defaults maxConcurrentJob to 1 when provider is not found', async () => {
    integrationManagerMock.getSocialIntegrationUnchecked.mockReturnValue(undefined);

    await service.startWorkflow('unknown-provider', 'post-unknown', 'org-6', 'QUEUE' as State);

    expect(inngest.send).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'post/publish',
        data: expect.objectContaining({
          taskQueue: 'unknown',
          maxConcurrentJob: 1,
        }),
      })
    );
  });

  it('PV-09 regression: startWorkflow resolves the pinned provider version', async () => {
    integrationManagerMock.getSocialIntegrationUnchecked.mockImplementation(
      (_id: string, version?: string) =>
        version === 'v1'
          ? { maxConcurrentJob: 7 }
          : { maxConcurrentJob: 99 }
    );

    await service.startWorkflow('x', 'post-v1', 'org-7', 'QUEUE' as State, 'v1');

    expect(integrationManagerMock.getSocialIntegrationUnchecked).toHaveBeenCalledWith(
      'x',
      'v1'
    );
    expect(inngest.send).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'post/publish',
        data: expect.objectContaining({
          maxConcurrentJob: 7,
        }),
      })
    );
  });
});

// ── POSTS_REMEDIATION tasks 0.5, 0.8, 1.2, 1.5, 1.6, 1.7, 4.1b, 4.4e ──

function makePostsService(overrides: Record<string, any> = {}) {
  const postRepository = {
    getPost: vi.fn(),
    getPostById: vi.fn(),
    getComments: vi.fn().mockResolvedValue([]),
    getPostsByGroup: vi.fn().mockResolvedValue([]),
    getGroupCreationMethods: vi.fn().mockResolvedValue([]),
    deletePost: vi.fn().mockResolvedValue({ count: 0, post: null, posts: [] }),
    deletePostsForGroups: vi.fn().mockResolvedValue({ count: 0, posts: [] }),
    deleteImportedPostsByGroup: vi.fn().mockResolvedValue({ count: 0, ids: [] }),
    getPostRootsByGroup: vi.fn(),
    getCampaignDrafts: vi.fn().mockResolvedValue([]),
    getTags: vi.fn().mockResolvedValue([]),
    hasPublishedPostForUpdate: vi.fn().mockResolvedValue(false),
    updatePostMetadata: vi.fn().mockResolvedValue({ group: 'group-1', channels: 1 }),
    getErrorsByPostIds: vi.fn(),
    changeState: vi.fn().mockResolvedValue(undefined),
    changePostStatus: vi.fn().mockResolvedValue(1),
    updateApprovalStatus: vi.fn().mockResolvedValue({ count: 1 }),
    changeDate: vi.fn().mockResolvedValue({ date: '2030-01-01' }),
    markPostPaused: vi.fn().mockResolvedValue(1),
    changeGroupDate: vi.fn().mockResolvedValue([{ id: 'p1' }, { id: 'p2' }]),
    countPostsFromDay: vi.fn().mockResolvedValue(0),
    countExistingPostsByIds: vi.fn().mockResolvedValue(0),
    getScheduledPostDates: vi.fn().mockResolvedValue([]),
    getPostsCountsByDates: vi.fn().mockResolvedValue([]),
    getAvailablePostingDates: vi.fn().mockResolvedValue([]),
    retryPost: vi.fn().mockResolvedValue({}),
    startRepeatGeneration: vi.fn().mockResolvedValue({ repeatGeneration: 1 }),
    createOrUpdatePosts: vi.fn(async (...args: any[]) =>
      (args[3] as any[]).map((_, i) => ({
        posts: [
          {
            id: `post-${i + 1}`,
            state: 'QUEUE',
            integration: { providerVersion: 'v1' },
          },
        ],
      }))
    ),
    ...overrides.postRepository,
  };
  const integrationManager = {
    getSocialIntegration: vi.fn(),
    getSocialIntegrationUnchecked: vi.fn().mockReturnValue({ maxConcurrentJob: 1 }),
    getSocialProviderName: vi.fn().mockReturnValue('X'),
    ...overrides.integrationManager,
  };
  const ragService = { enqueueIndexJob: vi.fn(), ...overrides.ragService };
  const integrationService = {
    getIntegrationsList: vi.fn().mockResolvedValue([]),
    findFreeDateTime: vi.fn().mockResolvedValue([]),
    getIntegrationById: vi.fn(),
    ...overrides.integrationService,
  };
  const shortLinkService = {
    shouldShortlink: vi.fn().mockResolvedValue({ ask: false, domain: undefined }),
    ...overrides.shortLinkService,
  };
  const campaignsRepository = {
    findById: vi.fn(),
    ...overrides.campaignsRepository,
  };
  const auditService = {
    create: vi.fn().mockResolvedValue(undefined),
    ...overrides.auditService,
  };
  const brandsService = {
    getBrandOwnedStrict: vi.fn().mockResolvedValue({ id: 'brand-1' }),
    ...overrides.brandsService,
  };
  const subscriptionService = {
    getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(null),
    getOrganizationCreatedAt: vi.fn().mockResolvedValue(new Date()),
    ...overrides.subscriptionService,
  };
  const fileService = {
    importFromUrl: vi.fn(),
    deleteFile: vi.fn().mockResolvedValue(undefined),
    getFileById: vi.fn().mockResolvedValue(null),
    getFileByPath: vi.fn().mockResolvedValue(null),
    ...overrides.fileService,
  };
  const notificationService = {
    notifyPostRescheduleFailure: vi.fn().mockResolvedValue(undefined),
    ...overrides.notificationService,
  };

  const service = new PostsService(
    postRepository as any, // _postRepository
    {} as any, // _analyticsRepository
    integrationManager as any, // _integrationManager
    integrationService as any, // _integrationService
    fileService as any, // _fileService
    shortLinkService as any, // _shortLinkService
    {} as any, // _openaiService
    {} as any, // _refreshIntegrationService
    ragService as any, // _ragService
    {} as any, // _storageService
    campaignsRepository as any, // _campaignsRepository
    auditService as any, // _auditService
    subscriptionService as any, // _subscriptionService
    brandsService as any, // _brandsService
    notificationService as any, // _notificationService
  );

  return { service, postRepository, integrationManager, integrationService, fileService, shortLinkService, campaignsRepository, auditService, brandsService, subscriptionService, ragService, notificationService };
}

describe('validateAndCreatePost — RESTRICT_UPLOAD_DOMAINS', () => {
  const savedRestrict = process.env.RESTRICT_UPLOAD_DOMAINS;

  beforeEach(() => {
    process.env.RESTRICT_UPLOAD_DOMAINS = 'app.example.com,cdn.example.com';
  });

  afterEach(() => {
    if (savedRestrict === undefined) delete process.env.RESTRICT_UPLOAD_DOMAINS;
    else process.env.RESTRICT_UPLOAD_DOMAINS = savedRestrict;
  });

  // Runs the real `mapTypeToPost` (and therefore `CreatePostDto` → `MediaDto`
  // → `ValidUrlPath`) so the regression covers the validation that now owns
  // the upload-domain allowlist. Only the downstream post work is stubbed.
  const makeReplaceDraftService = () => {
    const { service, integrationService } = makePostsService();
    integrationService.getIntegrationById.mockResolvedValue({
      id: 'int-1',
      organizationId: 'org-1',
      providerIdentifier: 'x',
      providerVersion: 'v1',
    });
    vi.spyOn(service as any, 'validatePosts').mockResolvedValue([]);
    const createPost = vi
      .spyOn(service as any, 'createPost')
      .mockResolvedValue([]);

    return { service, createPost };
  };

  const replaceDraftBody = (path: string) => ({
    type: 'schedule',
    date: '2099-01-01T10:00:00.000Z',
    shortLink: false,
    tags: [],
    posts: [
      {
        integration: { id: 'int-1' },
        settings: { __type: 'x' },
        value: [{ content: 'hello', image: [{ id: 'file-1', path }] }],
      },
    ],
  });

  it('accepts media on any comma-separated allowed host for a replaceDraft', async () => {
    const { service, createPost } = makeReplaceDraftService();

    await expect(
      service.validateAndCreatePost(
        'org-1',
        replaceDraftBody('https://cdn.example.com/uploads/a.png') as any,
        'WEB' as any,
        true
      )
    ).resolves.toEqual([]);

    expect(createPost).toHaveBeenCalled();
  });

  it('still rejects media on a host outside the allowlist for a replaceDraft', async () => {
    const { service, createPost } = makeReplaceDraftService();

    await expect(
      service.validateAndCreatePost(
        'org-1',
        replaceDraftBody('https://evil.example/app.example.com/a.png') as any,
        'WEB' as any,
        true
      )
    ).rejects.toMatchObject({ status: 400 });

    expect(createPost).not.toHaveBeenCalled();
  });
});

describe('connected channel provider resolution', () => {
  const provider = () => ({
    checkValidity: vi.fn().mockResolvedValue(true),
    maxLength: vi.fn().mockReturnValue(280),
    stripLinks: vi.fn().mockReturnValue(false),
  });

  it('validates a connected channel when the new-connection gate rejects it', async () => {
    const { service, integrationService, integrationManager } = makePostsService();
    integrationService.getIntegrationById.mockResolvedValue({
      id: 'int-1',
      organizationId: 'org-1',
      providerIdentifier: 'x',
      providerVersion: 'v1',
      additionalSettings: '[]',
      name: 'Connected X account',
    });
    integrationManager.getSocialIntegration.mockRejectedValue(
      new Error('Integration not available: x')
    );
    integrationManager.getSocialIntegrationUnchecked.mockReturnValue(provider());

    const [result] = await service.validatePosts('org-1', [
      {
        type: 'draft',
        integration: { id: 'int-1' },
        settings: { __type: 'x' },
        value: [{ content: 'Draft text', image: [] }],
      },
    ]);

    expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledWith('x', 'v1');
    expect(integrationManager.getSocialIntegration).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      id: 'int-1',
      identifier: 'x',
      errors: true,
      emptyContent: false,
      tooLong: false,
    });
  });

  it('creates a draft for a connected channel when the new-connection gate rejects it', async () => {
    const { service, integrationManager, postRepository } = makePostsService();
    integrationManager.getSocialIntegration.mockRejectedValue(
      new Error('Integration not available: x')
    );
    integrationManager.getSocialIntegrationUnchecked.mockReturnValue(provider());
    postRepository.createOrUpdatePosts.mockResolvedValue([
      {
        posts: [
          {
            id: 'draft-1',
            state: 'DRAFT',
            integration: { providerVersion: 'v1' },
          },
        ],
      },
    ]);
    vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);

    const result = await service.createPost(
      'org-1',
      {
        type: 'draft',
        shortLink: false,
        tags: [],
        posts: [
          {
            integration: { id: 'int-1' },
            settings: { __type: 'x' },
            value: [{ content: 'Draft text', image: [] }],
          },
        ],
      } as any,
      'WEB'
    );

    expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledWith('x');
    expect(integrationManager.getSocialIntegration).not.toHaveBeenCalled();
    expect(result).toEqual([{ postId: 'draft-1', integration: 'int-1' }]);
  });

  it.each(['schedule', 'now'] as const)(
    'keeps the availability gate for a %s post',
    async (type) => {
      const { service, integrationManager, postRepository } = makePostsService();
      integrationManager.getSocialIntegration.mockRejectedValue(
        new NotFoundException('Integration not available: x')
      );
      integrationManager.getSocialIntegrationUnchecked.mockReturnValue(provider());

      await expect(
        service.createPost(
          'org-1',
          {
            type,
            date: '2099-01-01T10:00:00',
            shortLink: false,
            tags: [],
            posts: [
              {
                integration: { id: 'int-1' },
                settings: { __type: 'x' },
                value: [{ content: 'Scheduled text', image: [] }],
              },
            ],
          } as any,
          'WEB'
        )
      ).rejects.toThrow('Integration not available: x');

      expect(integrationManager.getSocialIntegration).toHaveBeenCalledWith('x', 'org-1');
      expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
      expect(postRepository.createOrUpdatePosts).not.toHaveBeenCalled();
    }
  );

  it('sends a UTC wall time for a post-now request', async () => {
    const { service, integrationManager, integrationService, postRepository } =
      makePostsService();
    integrationService.getIntegrationById.mockResolvedValue({
      id: 'int-1',
      organizationId: 'org-1',
      providerIdentifier: 'x',
      providerVersion: 'v1',
      additionalSettings: '[]',
      name: 'Connected X account',
    });
    integrationManager.getSocialIntegration.mockReturnValue(provider());
    postRepository.createOrUpdatePosts.mockResolvedValue([
      {
        posts: [
          {
            id: 'post-1',
            state: 'QUEUE',
            integration: { providerVersion: 'v1' },
          },
        ],
      },
    ]);
    vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);

    const before = dayjs.utc().format('YYYY-MM-DDTHH:mm:00');
    await service.createPost(
      'org-1',
      {
        type: 'now',
        shortLink: false,
        tags: [],
        posts: [
          {
            integration: { id: 'int-1' },
            settings: { __type: 'x' },
            value: [{ content: 'Publish now', image: [] }],
          },
        ],
      } as any,
      'WEB'
    );
    const after = dayjs.utc().format('YYYY-MM-DDTHH:mm:00');

    expect([before, after]).toContain(
      postRepository.createOrUpdatePosts.mock.calls[0][2]
    );
  });

  it('persists every body of an edited group in one batch', async () => {
    const { service, integrationManager, postRepository } = makePostsService();
    integrationManager.getSocialIntegration.mockResolvedValue(provider());
    postRepository.createOrUpdatePosts.mockResolvedValue([
      { posts: [{ id: 'post-a', state: 'QUEUE', integration: { providerVersion: 'v1' } }] },
      { posts: [{ id: 'post-b', state: 'QUEUE', integration: { providerVersion: 'v1' } }] },
    ]);
    const startSpy = vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);

    const result = await service.createPost(
      'org-1',
      {
        type: 'schedule',
        date: '2099-01-01T10:00:00',
        shortLink: false,
        tags: [],
        posts: [
          {
            integration: { id: 'int-1' },
            group: 'group-1',
            settings: { __type: 'x' },
            value: [{ content: 'First channel', image: [], delay: 0 }],
          },
          {
            integration: { id: 'int-2' },
            group: 'group-1',
            settings: { __type: 'x' },
            value: [{ content: 'Second channel', image: [], delay: 0 }],
          },
        ],
      } as any,
      'WEB'
    );

    expect(postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(1);
    expect(postRepository.createOrUpdatePosts.mock.calls[0][3]).toEqual([
      expect.objectContaining({ group: 'group-1', integration: { id: 'int-1' } }),
      expect.objectContaining({ group: 'group-1', integration: { id: 'int-2' } }),
    ]);
    expect(startSpy).toHaveBeenCalledTimes(2);
    expect(result).toEqual([
      { postId: 'post-a', integration: 'int-1' },
      { postId: 'post-b', integration: 'int-2' },
    ]);
  });

  it('logs and resolves when starting the workflow fails after create', async () => {
    const { service, integrationManager, postRepository } = makePostsService();
    integrationManager.getSocialIntegration.mockResolvedValue(provider());
    postRepository.createOrUpdatePosts.mockResolvedValue([
      {
        posts: [
          {
            id: 'post-1',
            state: 'QUEUE',
            integration: { providerVersion: 'v1' },
          },
        ],
      },
    ]);
    const errorSpy = vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
    vi.spyOn(service, 'startWorkflow').mockRejectedValue(
      new Error('provider down')
    );

    await expect(
      service.createPost(
        'org-1',
        {
          type: 'schedule',
          date: '2099-01-01T10:00:00',
          shortLink: false,
          tags: [],
          posts: [
            {
              integration: { id: 'int-1' },
              settings: { __type: 'x' },
              value: [{ content: 'Scheduled text', image: [] }],
            },
          ],
        } as any,
        'WEB'
      )
    ).resolves.toEqual([{ postId: 'post-1', integration: 'int-1' }]);

    await vi.waitFor(() => {
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Failed to start publishing workflow for post post-1'
        )
      );
    });
    errorSpy.mockRestore();
  });
});

describe('post relation ownership', () => {
  const body = (relations: Record<string, string> = {}, channels = 1) => ({
    type: 'draft',
    shortLink: false,
    tags: [],
    ...relations,
    posts: Array.from({ length: channels }, () => ({
      settings: {},
      value: [{ content: 'Draft text', image: [] }],
    })),
  }) as any;

  const createdPost = {
    posts: [{ id: 'draft-1', state: 'DRAFT', integration: null }],
  };

  it('rejects a missing or foreign campaign before writing', async () => {
    const { service, postRepository, campaignsRepository } = makePostsService();
    campaignsRepository.findById.mockResolvedValue(null);
    postRepository.createOrUpdatePosts.mockResolvedValue([createdPost]);

    await expect(
      service.createPost('org-1', body({ campaignId: 'foreign' }), 'WEB')
    ).rejects.toMatchObject({ status: 404, message: 'Campaign not found' });
    expect(postRepository.createOrUpdatePosts).not.toHaveBeenCalled();
  });

  it('rejects a missing or foreign brand before writing', async () => {
    const { service, postRepository, brandsService } = makePostsService();
    brandsService.getBrandOwnedStrict.mockRejectedValue(
      new NotFoundException('Brand not found')
    );
    postRepository.createOrUpdatePosts.mockResolvedValue([createdPost]);

    await expect(
      service.createPost('org-1', body({ brandId: 'foreign' }), 'WEB')
    ).rejects.toMatchObject({ status: 404, message: 'Brand not found' });
    expect(postRepository.createOrUpdatePosts).not.toHaveBeenCalled();
  });

  it('validates same-org relations once for a multi-channel request', async () => {
    const { service, postRepository, campaignsRepository, brandsService } = makePostsService();
    campaignsRepository.findById.mockResolvedValue({ id: 'campaign-1', utmEnabled: false });
    postRepository.createOrUpdatePosts.mockResolvedValue([createdPost, createdPost]);

    await expect(
      service.createPost(
        'org-1',
        body({ campaignId: 'campaign-1', brandId: 'brand-1' }, 2),
        'WEB'
      )
    ).resolves.toHaveLength(2);
    expect(campaignsRepository.findById).toHaveBeenCalledTimes(1);
    expect(campaignsRepository.findById).toHaveBeenCalledWith('campaign-1', 'org-1');
    expect(brandsService.getBrandOwnedStrict).toHaveBeenCalledTimes(1);
    expect(brandsService.getBrandOwnedStrict).toHaveBeenCalledWith('org-1', 'brand-1');
  });
});

describe('internal post comments', () => {
  it('loads comments after verifying post ownership', async () => {
    const comments = [{ id: 'comment-1', content: 'Internal note' }];
    const { service, postRepository } = makePostsService();
    postRepository.getPost.mockResolvedValue({ id: 'post-1', organizationId: 'org-1' });
    postRepository.getComments.mockResolvedValue(comments);

    await expect(service.getComments('org-1', 'post-1')).resolves.toEqual(comments);
    expect(postRepository.getPost).toHaveBeenCalledWith('post-1', 'org-1');
    expect(postRepository.getComments).toHaveBeenCalledWith('org-1', 'post-1');
  });

  it('rejects a missing or foreign post without reading comments', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPost.mockResolvedValue(null);

    await expect(service.getComments('org-1', 'foreign-post')).rejects.toMatchObject({
      status: 400,
      message: 'Post not found',
    });
    expect(postRepository.getComments).not.toHaveBeenCalled();
  });
});

describe('createPost — media ownership', () => {
  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
  });

  const body = (image: any[]) => ({
    date: '2030-01-01T00:00:00.000Z',
    order: 'order-1',
    shortLink: false,
    type: 'draft',
    tags: [],
    posts: [
      {
        integration: { id: 'int-1' },
        group: 'group-1',
        settings: { __type: 'x' },
        value: [{ id: 'value-1', content: 'hello', delay: 0, image }],
      },
    ],
  });

  it('rejects media that does not resolve to an owned File row', async () => {
    const { service, postRepository, fileService } = makePostsService();
    fileService.getFileById.mockResolvedValue(null);
    fileService.getFileByPath.mockResolvedValue(null);

    await expect(
      service.createPost(
        'org-1',
        body([{ id: 'other-org-file', path: '/../../etc/passwd.png' }]) as any,
        'WEB'
      )
    ).rejects.toMatchObject({ status: 400 });

    expect(postRepository.createOrUpdatePosts).not.toHaveBeenCalled();
  });

  it('drops media that no longer resolves when a copy opts in, keeping the draft', async () => {
    const { service, postRepository, fileService } = makePostsService();
    fileService.getFileById.mockResolvedValue(null);
    fileService.getFileByPath.mockResolvedValue(null);
    const onUnresolvedMedia = vi.fn();
    vi.spyOn(service as any, 'startWorkflow').mockResolvedValue(undefined);

    await service.createPost(
      'org-1',
      body([
        { id: 'deleted-file', path: '/uploads/org1/gone.png' },
        { id: 'external', path: 'https://cdn.example.com/a.png' },
      ]) as any,
      'WEB',
      undefined,
      { onUnresolvedMedia }
    );

    const stored = postRepository.createOrUpdatePosts.mock.calls[0][3][0] as any;
    expect(stored.value[0].image).toEqual([
      {
        id: 'external',
        path: 'https://cdn.example.com/a.png',
        url: 'https://cdn.example.com/a.png',
      },
    ]);
    expect(onUnresolvedMedia).toHaveBeenCalledTimes(1);
    expect(onUnresolvedMedia).toHaveBeenCalledWith({
      id: 'deleted-file',
      path: '/uploads/org1/gone.png',
    });
    expect(postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(1);
  });

  it("rejects another organization's media id", async () => {
    const { service, postRepository, fileService } = makePostsService();
    const savedFrontendUrl = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = 'https://app.example.com';
    fileService.getFileById.mockResolvedValue(null);
    fileService.getFileByPath.mockResolvedValue(null);

    try {
      await expect(
        service.createPost(
          'org-1',
          body([
            {
              id: 'other-org-file',
              path: 'https://app.example.com/uploads/other-org/a.png',
            },
          ]) as any,
          'WEB'
        )
      ).rejects.toMatchObject({ status: 400 });

      expect(fileService.getFileByPath).toHaveBeenCalledWith(
        'org-1',
        'https://app.example.com/uploads/other-org/a.png'
      );
      expect(postRepository.createOrUpdatePosts).not.toHaveBeenCalled();
    } finally {
      if (savedFrontendUrl === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = savedFrontendUrl;
    }
  });

  it('persists the stored path of an owned File row, not the client path', async () => {
    const { service, postRepository, fileService } = makePostsService();
    fileService.getFileById.mockResolvedValue({
      id: 'file-1',
      path: 'https://cdn.example.com/uploads/a.png',
    });
    vi.spyOn(service as any, 'startWorkflow').mockResolvedValue(undefined);

    await service.createPost(
      'org-1',
      body([{ id: 'file-1', path: '/../../etc/passwd.png' }]) as any,
      'WEB'
    );

    const stored = postRepository.createOrUpdatePosts.mock.calls[0][3][0] as any;
    expect(stored.value[0].image[0]).toMatchObject({
      id: 'file-1',
      path: 'https://cdn.example.com/uploads/a.png',
    });
  });

  it('keeps an absolute http(s) URL without requiring a File row', async () => {
    const { service, postRepository, fileService } = makePostsService();
    fileService.getFileById.mockResolvedValue(null);
    fileService.getFileByPath.mockResolvedValue(null);
    vi.spyOn(service as any, 'startWorkflow').mockResolvedValue(undefined);

    await service.createPost(
      'org-1',
      body([{ id: 'external', path: 'https://cdn.example.com/a.png' }]) as any,
      'WEB'
    );

    const stored = postRepository.createOrUpdatePosts.mock.calls[0][3][0] as any;
    expect(stored.value[0].image[0].path).toBe('https://cdn.example.com/a.png');
  });
});

describe('KAN-1063 — createPost is all-or-nothing across selected channels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.mocked(inngest.send).mockResolvedValue(undefined);
  });

  const makeBody = (channelIds: string[]) => ({
    type: 'schedule',
    date: '2999-01-01T00:00:00.000Z',
    shortLink: false,
    tags: [],
    posts: channelIds.map((id) => ({
      integration: { id },
      settings: { __type: 'x' },
      value: [{ content: `hello ${id}`, image: [] }],
    })),
  });

  function setup() {
    const ctx = makePostsService();
    const getSocialIntegration = vi.fn().mockResolvedValue({
      stripLinks: () => false,
    });
    (ctx.service as any)._integrationManager.getSocialIntegration =
      getSocialIntegration;
    (ctx.service as any)._ragService = { enqueueIndexJob: vi.fn() };
    return { ...ctx, getSocialIntegration };
  }

  it('prepares every channel before persisting any of them', async () => {
    const { service, postRepository, getSocialIntegration } = setup();
    getSocialIntegration
      .mockResolvedValueOnce({ stripLinks: () => false })
      .mockRejectedValueOnce(new Error('provider resolution failed'));

    await expect(
      service.createPost('org-1', makeBody(['int-1', 'int-2']) as any, 'WEB' as any),
    ).rejects.toThrow('provider resolution failed');

    expect(postRepository.createOrUpdatePosts).not.toHaveBeenCalled();
    expect(inngest.send).not.toHaveBeenCalled();
  });

  it('persists all channels in one batch and dispatches workflows only afterwards', async () => {
    const { service, postRepository } = setup();
    const order: string[] = [];
    postRepository.createOrUpdatePosts.mockImplementation(async () => {
      order.push('persist');
      return [
        { posts: [{ id: 'post-1', state: 'QUEUE', integration: { providerVersion: 'v1' } }] },
        { posts: [{ id: 'post-2', state: 'QUEUE', integration: { providerVersion: 'v1' } }] },
      ];
    });
    const startSpy = vi
      .spyOn(service, 'startWorkflow')
      .mockImplementation(async () => {
        order.push('workflow');
      });

    const result = await service.createPost(
      'org-1',
      makeBody(['int-1', 'int-2']) as any,
      'WEB' as any,
    );

    expect(postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(1);
    const [, , , bodies] = postRepository.createOrUpdatePosts.mock.calls[0];
    expect(bodies.map((b: any) => b.integration.id)).toEqual(['int-1', 'int-2']);
    expect(order).toEqual(['persist', 'workflow', 'workflow']);
    expect(startSpy).toHaveBeenNthCalledWith(1, 'x', 'post-1', 'org-1', 'QUEUE', 'v1');
    expect(startSpy).toHaveBeenNthCalledWith(2, 'x', 'post-2', 'org-1', 'QUEUE', 'v1');
    expect(result).toEqual([
      { postId: 'post-1', integration: 'int-1' },
      { postId: 'post-2', integration: 'int-2' },
    ]);
  });

  it('does not dispatch any workflow when the persistence transaction fails', async () => {
    const { service, postRepository } = setup();
    postRepository.createOrUpdatePosts.mockRejectedValue(
      new Error('channel B write failed'),
    );
    const startSpy = vi.spyOn(service, 'startWorkflow');

    await expect(
      service.createPost('org-1', makeBody(['int-1', 'int-2']) as any, 'WEB' as any),
    ).rejects.toThrow('channel B write failed');

    expect(startSpy).not.toHaveBeenCalled();
    expect(inngest.send).not.toHaveBeenCalled();
  });

  it('keeps the committed posts and continues when a workflow dispatch fails', async () => {
    const { service, postRepository } = setup();
    postRepository.createOrUpdatePosts.mockResolvedValue([
      { posts: [{ id: 'post-1', state: 'QUEUE', integration: { providerVersion: 'v1' } }] },
      { posts: [{ id: 'post-2', state: 'QUEUE', integration: { providerVersion: 'v1' } }] },
    ]);
    const startSpy = vi
      .spyOn(service, 'startWorkflow')
      .mockRejectedValueOnce(new Error('dispatch down'))
      .mockResolvedValueOnce(undefined);

    await expect(
      service.createPost('org-1', makeBody(['int-1', 'int-2']) as any, 'WEB' as any),
    ).resolves.toHaveLength(2);

    expect(startSpy).toHaveBeenCalledTimes(2);
  });
});

describe('0.5 — strip decrypted integration secrets from HTTP reads', () => {
  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
  });

  it('getPost returns 404 when the org-scoped root does not exist', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPost.mockResolvedValue(null);

    await expect(service.getPost('org-1', 'missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('getPost result has no token/refreshToken on integration', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPost.mockResolvedValue({
      id: 'p1',
      group: 'g1',
      image: '[]',
      settings: '{}',
      integrationId: 'int-1',
      integration: {
        id: 'int-1',
        providerIdentifier: 'x',
        name: 'My X',
        picture: 'pic.png',
        profile: 'handle',
        token: 'SECRET_TOKEN',
        refreshToken: 'SECRET_REFRESH',
        customInstanceDetails: 'SECRET_INSTANCE',
      },
      childrenPost: [],
    });

    const result = await service.getPost('org-1', 'p1');
    const integration = (result.posts[0] as any).integration;

    expect(integration.token).toBeUndefined();
    expect(integration.refreshToken).toBeUndefined();
    expect(integration.customInstanceDetails).toBeUndefined();
    expect(integration.id).toBe('int-1');
    expect(integration.providerIdentifier).toBe('x');
    expect(integration.providerName).toBe('X');
    expect(integration.name).toBe('My X');
    expect(integration.picture).toBe('pic.png');
    expect(integration.profile).toBe('handle');
  });
});

describe('0.8 / 4.4e — unique publish event id + inngest-disabled warning', () => {
  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
    vi.mocked(inngest.send).mockResolvedValue(undefined);
    (PostsService as any)._inngestDisabledWarned = false;
  });

  it('emits a post/publish id matching /^post_.*_/ that differs between two sends', async () => {
    const { service } = makePostsService();

    await service.startWorkflow('x', 'post-123', 'org-1', 'QUEUE' as State);
    await service.startWorkflow('x', 'post-123', 'org-1', 'QUEUE' as State);

    const publishSends = vi
      .mocked(inngest.send)
      .mock.calls.map((c) => c[0] as any)
      .filter((e) => e.name === 'post/publish');

    expect(publishSends).toHaveLength(2);
    expect(publishSends[0].id).toMatch(/^post_.*_/);
    expect(publishSends[1].id).toMatch(/^post_.*_/);
    expect(publishSends[0].id).not.toBe(publishSends[1].id);
  });

  it('4.4e — warns once when USE_INNGEST is disabled and sends nothing', async () => {
    const { service } = makePostsService();
    vi.mocked(isInngestEnabled).mockReturnValue(false);
    const { Logger } = await import('@nestjs/common');
    const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);

    await service.startWorkflow('x', 'post-1', 'org-1', 'QUEUE' as State);
    await service.startWorkflow('x', 'post-2', 'org-1', 'QUEUE' as State);

    const inngestWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes('USE_INNGEST'));
    expect(inngestWarns).toHaveLength(1);
    expect(inngest.send).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe('draft completeness guards', () => {
  it('cancels a channel-less draft without resolving a provider', async () => {
    const { service, integrationManager } = makePostsService();
    vi.mocked(isInngestEnabled).mockReturnValue(true);

    await service.startWorkflow(undefined, 'draft-1', 'org-1', 'DRAFT');

    expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
    expect(inngest.send).toHaveBeenCalledTimes(1);
    expect(inngest.send).toHaveBeenCalledWith({
      name: 'post/cancel',
      data: { postId: 'draft-1' },
    });
  });

  it('refuses to schedule a draft without a channel and date', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'draft-1',
      state: 'DRAFT',
      publishDate: null,
      integration: null,
    });

    await expect(
      service.changePostStatus('org-1', 'draft-1', 'schedule')
    ).rejects.toThrow('A channel and date are required before scheduling');
    expect(postRepository.changeState).not.toHaveBeenCalled();
  });

  it('preserves draft mode through the public replaceDraft mapping', async () => {
    const { service, integrationService } = makePostsService();
    const result = await service.mapTypeToPost(
      {
        type: 'draft',
        shortLink: false,
        tags: [],
        posts: [{ value: [{ content: 'Draft text', image: [] }] }],
      } as any,
      'org-1',
      true
    );

    expect(result.type).toBe('draft');
    expect(result.posts[0].type).toBe('draft');
    expect(integrationService.getIntegrationById).not.toHaveBeenCalled();
  });

  it('preflights a channel-less draft using the outer draft type', async () => {
    const { service, integrationService } = makePostsService({
      integrationService: {
        getIntegrationsByIds: vi.fn().mockResolvedValue([]),
      },
    });

    const response = await service.preflightCheck('org-1', {
      type: 'draft',
      posts: [{ value: [{ content: 'Draft text', image: [] }] }],
    } as any);

    expect(response.results[0]).toMatchObject({
      integrationId: '',
      identifier: 'draft',
      valid: true,
      warnings: [],
      blocks: [],
      findings: [],
    });
    expect(response.passed).toBe(true);
    expect(integrationService.getIntegrationById).not.toHaveBeenCalled();
  });

  it('persists a channel-less draft without provider resolution or workflow dispatch', async () => {
    const { service, integrationManager, postRepository } = makePostsService();
    postRepository.createOrUpdatePosts.mockResolvedValue([
      { posts: [{ id: 'draft-1', state: 'DRAFT', integration: null }] },
    ]);
    const startSpy = vi.spyOn(service, 'startWorkflow');

    await service.createPost(
      'org-1',
      {
        type: 'draft',
        shortLink: false,
        tags: [],
        posts: [
          {
            type: 'draft',
            value: [{ content: 'Draft text', image: [] }],
            settings: {},
          },
        ],
      } as any,
      'WEB'
    );

    expect(integrationManager.getSocialIntegration).not.toHaveBeenCalled();
    expect(postRepository.createOrUpdatePosts).toHaveBeenCalledWith(
      'draft',
      'org-1',
      undefined,
      [expect.objectContaining({ type: 'draft' })],
      [],
      'WEB',
      undefined,
      undefined,
      undefined,
      undefined
    );
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('preserves null date and missing integration when cloning a draft', () => {
    const { service } = makePostsService();
    const body = service.buildCreateDtoFromPost({
      content: 'Draft text',
      image: '[]',
      settings: '{}',
      publishDate: null,
      integration: null,
      integrationId: null,
    });

    expect(body.date).toBeUndefined();
    expect(body.posts[0].integration).toBeUndefined();
  });

  it('flattens every nested follow-up in order with content, media and delay', () => {
    const { service } = makePostsService();
    const body = service.buildCreateDtoFromPost({
      content: 'Root message',
      image: '[{"id":"media-root","path":"root.png"}]',
      delay: 0,
      settings: '{}',
      integration: { id: 'channel-1' },
      publishDate: new Date('2030-01-01T00:00:00.000Z'),
      childrenPost: [
        {
          content: 'Second message',
          image: '[{"id":"media-2","path":"second.png"}]',
          delay: 5,
          childrenPost: [
            {
              content: 'Third message',
              image: '[]',
              delay: 10,
              childrenPost: [],
            },
          ],
        },
      ],
    });

    expect(body.posts[0].value).toEqual([
      {
        content: 'Root message',
        image: [{ id: 'media-root', path: 'root.png' }],
        delay: 0,
      },
      {
        content: 'Second message',
        image: [{ id: 'media-2', path: 'second.png' }],
        delay: 5,
      },
      {
        content: 'Third message',
        image: [],
        delay: 10,
      },
    ]);
  });
});

describe('1.2 — changePostStatus approval gate', () => {
  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
    vi.mocked(inngest.send).mockResolvedValue(undefined);
  });

  it.each([
    ['PUBLISHED', 'schedule'],
    ['PUBLISHED', 'draft'],
    ['PUBLISHING', 'schedule'],
    ['PUBLISHING', 'draft'],
  ] as const)('rejects moving a %s post to %s', async (state, status) => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state,
      publishDate: new Date('2030-01-01T00:00:00.000Z'),
      integration: { providerIdentifier: 'x' },
    });
    const startSpy = vi.spyOn(service, 'startWorkflow');

    await expect(service.changePostStatus('org-1', 'p1', status)).rejects.toThrow(
      'Only draft, queued, or failed posts can change status'
    );
    expect(postRepository.changeState).not.toHaveBeenCalled();
    expect(postRepository.changePostStatus).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('does not dispatch when the source state changes before the atomic update', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state: 'DRAFT',
      publishDate: new Date('2030-01-01T00:00:00.000Z'),
      integration: { id: 'int-1', providerIdentifier: 'x' },
    });
    vi.spyOn(service, 'validatePosts').mockResolvedValue([
      {
        id: 'int-1',
        identifier: 'x',
        name: 'X',
        valid: true,
        settingsError: '',
        errors: true,
        emptyContent: false,
        tooLong: false,
        maximumCharacters: 280,
        characterCount: 5,
      } as any,
    ]);
    postRepository.changePostStatus.mockResolvedValue(0);
    const startSpy = vi.spyOn(service, 'startWorkflow');

    await expect(service.changePostStatus('org-1', 'p1', 'schedule')).rejects.toThrow(
      'Only draft, queued, or failed posts can change status'
    );
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('rejects promoting a pending campaign draft to schedule', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      campaignId: 'camp-1',
      approvalStatus: 'pending',
      publishDate: new Date('2030-01-01T00:00:00.000Z'),
      integration: { providerIdentifier: 'x' },
    });

    await expect(service.changePostStatus('org-1', 'p1', 'schedule')).rejects.toThrow(
      'Draft not approved',
    );
    expect(postRepository.changeState).not.toHaveBeenCalled();
  });

  it('allows promoting an approved campaign draft', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      campaignId: 'camp-1',
      approvalStatus: 'approved',
      publishDate: new Date('2030-01-01T00:00:00.000Z'),
      integration: { id: 'int-1', providerIdentifier: 'x' },
    });
    vi.spyOn(service, 'validatePosts').mockResolvedValue([
      {
        id: 'int-1',
        identifier: 'x',
        name: 'X',
        valid: true,
        settingsError: '',
        errors: true,
        emptyContent: false,
        tooLong: false,
        maximumCharacters: 280,
        characterCount: 5,
      } as any,
    ]);

    await expect(service.changePostStatus('org-1', 'p1', 'schedule')).resolves.toEqual({
      id: 'p1',
      state: 'QUEUE',
    });
    expect(postRepository.changePostStatus).toHaveBeenCalledWith('p1', 'QUEUE', 'org-1');
  });

  it('logs and resolves when restarting the workflow fails', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      publishDate: new Date('2030-01-01T00:00:00.000Z'),
      integration: { id: 'int-1', providerIdentifier: 'x' },
    });
    vi.spyOn(service, 'validatePosts').mockResolvedValue([
      {
        id: 'int-1',
        identifier: 'x',
        name: 'X',
        valid: true,
        settingsError: '',
        errors: true,
        emptyContent: false,
        tooLong: false,
        maximumCharacters: 280,
        characterCount: 5,
      } as any,
    ]);
    const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(service, 'startWorkflow').mockRejectedValue(
      new Error('inngest down')
    );

    await expect(
      service.changePostStatus('org-1', 'p1', 'schedule')
    ).resolves.toEqual({
      id: 'p1',
      state: 'QUEUE',
    });

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to re-emit post/publish after status change for post p1'
      ),
      PostsService.name
    );
  });
});

describe('KAN-2821 — re-queueing old posts bumps publishDate past the aged-out sweep', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'));
    vi.clearAllMocks();
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.mocked(inngest.send).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const makeRealRepository = async (rows: any[]) => {
    const { PostsRepository: RealPostsRepository } = await vi.importActual<
      typeof import('./posts.repository')
    >('./posts.repository');
    const matchesWhere = (row: any, where: any): boolean => {
      if (!where) return true;
      if (typeof where.state === 'string' && row.state !== where.state) {
        return false;
      }
      if (where.state?.in && !where.state.in.includes(row.state)) return false;
      if (where.deletedAt === null && row.deletedAt != null) return false;
      if (where.integrationId?.not === null && row.integrationId == null) {
        return false;
      }
      if (where.pausedAt === null && row.pausedAt != null) return false;
      if (
        where.organization?.pausedAt === null &&
        row.organization?.pausedAt != null
      ) {
        return false;
      }
      if ('parentPostId' in where) {
        if (where.parentPostId === null) {
          if (row.parentPostId != null) return false;
        } else if (where.parentPostId?.not === null) {
          if (row.parentPostId == null) return false;
        }
      }
      if (typeof where.id === 'string' && row.id !== where.id) return false;
      if (where.id?.in && !where.id.in.includes(row.id)) return false;
      if (where.publishDate?.lt) {
        if (
          !row.publishDate ||
          row.publishDate.getTime() >= where.publishDate.lt.getTime()
        ) {
          return false;
        }
      }
      if (where.group?.in && !where.group.in.includes(row.group)) return false;
      return true;
    };
    const updateMany = vi.fn(async (args: any) => {
      let count = 0;
      for (const row of rows) {
        if (!matchesWhere(row, args.where)) continue;
        Object.assign(row, args.data);
        count += 1;
      }
      return { count };
    });
    const findMany = vi.fn(async (args: any) =>
      rows.filter((row) => matchesWhere(row, args.where))
    );
    const repository = Object.create(
      RealPostsRepository.prototype
    ) as InstanceType<typeof RealPostsRepository>;
    (repository as any)._post = { model: { post: { updateMany, findMany } } };
    return repository;
  };

  const makeRow = (over: any = {}) => ({
    id: 'p1',
    organizationId: 'org-1',
    state: 'ERROR',
    publishDate: new Date('2026-12-15T12:00:00.000Z'),
    deletedAt: null,
    integrationId: 'int-1',
    pausedAt: null,
    organization: { pausedAt: null },
    parentPostId: null,
    delay: 0,
    group: 'g1',
    updatedAt: new Date('2026-12-15T12:00:00.000Z'),
    integration: { id: 'int-1', providerIdentifier: 'x', providerVersion: 'v1' },
    ...over,
  });

  it.each(['ERROR', 'QUEUE'] as const)(
    'bumps a >2-day-old %s post and flagAgedOutQueueAsError does not match it',
    async (sourceState) => {
      const row = makeRow({ state: sourceState });
      const repository = await makeRealRepository([row]);
      const { service, postRepository } = makePostsService({
        postRepository: {
          getPostById: vi.fn(async () => ({ ...row })),
          changePostStatus: vi.fn(
            repository.changePostStatus.bind(repository)
          ),
          flagAgedOutQueueAsError: vi.fn(
            repository.flagAgedOutQueueAsError.bind(repository)
          ),
        },
      });
      const startWorkflow = vi
        .spyOn(service, 'startWorkflow')
        .mockResolvedValue(undefined);

      await expect(
        service.changePostStatus('org-1', 'p1', 'schedule')
      ).resolves.toEqual({ id: 'p1', state: 'QUEUE' });

      expect(row.state).toBe('QUEUE');
      expect(row.publishDate.toISOString()).toBe('2026-12-20T12:01:00.000Z');
      expect(postRepository.changePostStatus).toHaveBeenCalledWith(
        'p1',
        'QUEUE',
        'org-1',
        new Date('2026-12-20T12:01:00.000Z')
      );
      expect(startWorkflow).toHaveBeenCalledWith(
        'x',
        'p1',
        'org-1',
        State.QUEUE,
        'v1'
      );

      await expect(
        postRepository.flagAgedOutQueueAsError()
      ).resolves.toBe(0);
      expect(row.state).toBe('QUEUE');
      expect(row.error).toBeUndefined();
    }
  );

  it('keeps a future publishDate unchanged when re-queueing', async () => {
    const future = new Date('2027-01-01T12:00:00.000Z');
    const row = makeRow({ publishDate: future });
    const repository = await makeRealRepository([row]);
    const { service, postRepository } = makePostsService({
      postRepository: {
        getPostById: vi.fn(async () => ({ ...row })),
        changePostStatus: vi.fn(
          repository.changePostStatus.bind(repository)
        ),
      },
    });
    vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);

    await expect(
      service.changePostStatus('org-1', 'p1', 'schedule')
    ).resolves.toEqual({ id: 'p1', state: 'QUEUE' });

    expect(row.publishDate).toBe(future);
    expect(postRepository.changePostStatus).toHaveBeenCalledWith(
      'p1',
      'QUEUE',
      'org-1'
    );
  });
});

describe('approveDraft campaign membership gate', () => {
  it('rejects approving a detached draft without updating approval status', async () => {
    const { service, postRepository, auditService } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state: 'DRAFT',
      campaignId: null,
      content: 'Detached draft',
    });

    await expect(
      service.approveDraft('org-1', 'p1', 'user-1')
    ).rejects.toThrow('Draft is not attached to a campaign');
    expect(postRepository.updateApprovalStatus).not.toHaveBeenCalled();
    expect(auditService.create).not.toHaveBeenCalled();
  });

  it('approves a campaign draft and records the audit event', async () => {
    const { service, postRepository, campaignsRepository, auditService } =
      makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state: 'DRAFT',
      campaignId: 'camp-1',
      content: 'Campaign draft',
    });
    campaignsRepository.findById.mockResolvedValue({
      id: 'camp-1',
      name: 'Launch',
    });

    await expect(
      service.approveDraft('org-1', 'p1', 'user-1')
    ).resolves.toEqual({ id: 'p1', approvalStatus: 'approved' });
    expect(postRepository.updateApprovalStatus).toHaveBeenCalledWith(
      'p1',
      'org-1',
      'approved',
      'user-1'
    );
    expect(auditService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'campaign.draft.approve',
        entityId: 'camp-1',
        entityName: 'Launch',
      })
    );
  });
});

describe('1.2b — scheduling revalidates stored drafts', () => {
  const validResult = (overrides: Record<string, any> = {}) => ({
    id: 'int-1',
    identifier: 'youtube',
    name: 'YouTube',
    valid: true,
    settingsError: '',
    errors: true,
    emptyContent: false,
    tooLong: false,
    maximumCharacters: 5000,
    characterCount: 5,
    ...overrides,
  });

  const futurePost = (overrides: Record<string, any> = {}) => ({
    id: 'p1',
    group: 'g1',
    state: 'DRAFT',
    publishDate: dayjs.utc().add(1, 'day').toDate(),
    integrationId: 'int-1',
    integration: { id: 'int-1', providerIdentifier: 'youtube' },
    content: 'Draft text',
    image: '[]',
    settings: '{}',
    ...overrides,
  });

  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
    vi.mocked(inngest.send).mockResolvedValue(undefined);
  });

  it('rejects a past publishDate before changing state or starting work', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue(
      futurePost({ publishDate: dayjs.utc().subtract(1, 'day').toDate() })
    );
    const validateSpy = vi.spyOn(service, 'validatePosts');

    await expect(
      service.changePostStatus('org-1', 'p1', 'schedule')
    ).rejects.toThrow(
      'Cannot schedule a post in the past. Choose a future date before scheduling.'
    );

    expect(validateSpy).not.toHaveBeenCalled();
    expect(postRepository.changePostStatus).not.toHaveBeenCalled();
  });

  it.each(['ERROR', 'QUEUE'] as const)(
    're-queues a past-dated %s post without running the draft scheduling gate',
    async (state) => {
      const { service, postRepository } = makePostsService();
      postRepository.getPostById.mockResolvedValue(
        futurePost({
          state,
          publishDate: dayjs.utc().subtract(1, 'day').toDate(),
        })
      );
      const validateSpy = vi
        .spyOn(service, 'validatePosts')
        .mockRejectedValue(new Error('draft validation must not run'));
      const startSpy = vi
        .spyOn(service, 'startWorkflow')
        .mockResolvedValue(undefined);

      await expect(
        service.changePostStatus('org-1', 'p1', 'schedule')
      ).resolves.toEqual({ id: 'p1', state: 'QUEUE' });
      expect(validateSpy).not.toHaveBeenCalled();
      expect(postRepository.changePostStatus).toHaveBeenCalledWith(
        'p1',
        'QUEUE',
        'org-1',
        expect.any(Date)
      );
      expect(startSpy).toHaveBeenCalledWith(
        'youtube',
        'p1',
        'org-1',
        State.QUEUE,
        undefined
      );
    }
  );

  it('rejects a draft whose provider validation fails, with the provider error', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue(futurePost());
    vi.spyOn(service, 'validatePosts').mockResolvedValue([
      validResult({ errors: 'A video is required for YouTube' }) as any,
    ]);

    let caught: any;
    try {
      await service.changePostStatus('org-1', 'p1', 'schedule');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PostValidationException);
    expect(caught.getResponse()).toEqual({
      provider: 'youtube',
      name: 'YouTube',
      error: 'A video is required for YouTube',
    });
    expect(postRepository.changePostStatus).not.toHaveBeenCalled();
  });

  it('revalidates every value in the stored thread, root first', async () => {
    const { service, postRepository } = makePostsService();
    const root = futurePost();
    const child = futurePost({
      id: 'p2',
      parentPostId: 'p1',
      content: 'Thread reply',
      image: '[]',
    });
    postRepository.getPostById.mockResolvedValue(root);
    postRepository.getPostsByGroup.mockResolvedValue([child, root]);
    const validateSpy = vi
      .spyOn(service, 'validatePosts')
      .mockResolvedValue([validResult() as any]);

    await service.changePostStatus('org-1', 'p1', 'schedule');

    expect(validateSpy).toHaveBeenCalledWith('org-1', [
      expect.objectContaining({
        integration: { id: 'int-1' },
        value: [
          expect.objectContaining({ content: 'Draft text' }),
          expect.objectContaining({ content: 'Thread reply' }),
        ],
      }),
    ]);
  });

  it('blocks only the invalid draft when promoting a batch', async () => {
    const { service, postRepository, campaignsRepository } = makePostsService();
    (service as any)._auditService = { create: vi.fn() };
    const past = futurePost({
      id: 'p1',
      campaignId: 'camp-1',
      approvalStatus: 'approved',
      publishDate: dayjs.utc().subtract(1, 'day').toDate(),
    });
    const future = futurePost({
      id: 'p2',
      campaignId: 'camp-1',
      approvalStatus: 'approved',
    });
    postRepository.getPostById.mockImplementation(async (id: string) =>
      id === 'p1' ? past : future
    );
    campaignsRepository.findById.mockResolvedValue({ name: 'Campaign' });
    vi.spyOn(service, 'validatePosts').mockResolvedValue([
      validResult() as any,
    ]);

    await expect(
      service.promoteDrafts('org-1', 'camp-1', ['p1', 'p2'])
    ).resolves.toEqual([
      {
        id: 'p1',
        status: 'blocked',
        reason:
          'Cannot schedule a post in the past. Choose a future date before scheduling.',
      },
      { id: 'p2', status: 'promoted' },
    ]);
    expect(postRepository.changePostStatus).toHaveBeenCalledTimes(1);
    expect(postRepository.changePostStatus).toHaveBeenCalledWith(
      'p2',
      'QUEUE',
      'org-1'
    );
  });
});

describe('1.5 — bulkCreate enforces remaining POSTS_PER_MONTH budget', () => {
  const prev = process.env.STRIPE_PUBLISHABLE_KEY;

  // Complete Subscription shape so the effective-limit merge (add-ons +
  // overrides) is exercised, not just the tier column.
  const subscription = (overrides: Record<string, any> = {}) => ({
    subscriptionTier: 'STARTER',
    totalChannels: 3,
    extraStorageGb: 0,
    extraVideoExports: 0,
    extraChannels: 0,
    extraTeamMembers: 0,
    extraPosts: 0,
    extraBrandKits: 0,
    extraWebhooks: 0,
    extraCompetitors: 0,
    limitOverrides: null,
    gracePeriodEnd: null,
    createdAt: new Date(),
    ...overrides,
  });

  const bulkBody = (channels: number) => ({
    rows: [
      {
        content: 'hello',
        channels: Array.from({ length: channels }, (_, i) => `int-${i + 1}`),
        scheduleAt: '2999-01-01T00:00:00.000Z',
      } as any,
    ],
  });

  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY;
    else process.env.STRIPE_PUBLISHABLE_KEY = prev;
  });

  it('rejects a bulk request (402) when the org is at its monthly cap', async () => {
    const { service } = makePostsService({
      subscriptionService: {
        getSubscriptionByOrganizationId: vi
          .fn()
          .mockResolvedValue({ subscriptionTier: 'STARTER', createdAt: new Date() }), // 100/mo
      },
      postRepository: {
        countPostsFromDay: vi.fn().mockResolvedValue(400),
      },
    });

    await expect(
      service.bulkCreate('org-1', {
        rows: [
          {
            content: 'hello',
            channels: ['int-1'],
            scheduleAt: '2999-01-01T00:00:00.000Z',
          } as any,
        ],
      } as any),
    ).rejects.toMatchObject({ status: 402 });
  });

  it('uses the STARTER baseline when the org has no subscription', async () => {
    const { service } = makePostsService({
      subscriptionService: {
        getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(null),
      },
      postRepository: { countPostsFromDay: vi.fn().mockResolvedValue(0) },
    });

    await expect(
      service.bulkCreate('org-1', bulkBody(1) as any),
    ).resolves.toHaveProperty('rows');
  });

  it('rejects an over-cap batch without a subscription with 402, not a crash', async () => {
    const { service } = makePostsService({
      subscriptionService: {
        getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(null),
      },
      postRepository: { countPostsFromDay: vi.fn().mockResolvedValue(99) },
    });

    await expect(
      service.bulkCreate('org-1', bulkBody(2) as any),
    ).rejects.toMatchObject({ status: 402 });
  });

  it('counts purchased extraPosts toward the batch cap', async () => {
    const { service } = makePostsService({
      subscriptionService: {
        getSubscriptionByOrganizationId: vi
          .fn()
          .mockResolvedValue(subscription({ extraPosts: 500 })), // 600/mo
      },
      postRepository: { countPostsFromDay: vi.fn().mockResolvedValue(550) },
    });

    await expect(
      service.bulkCreate('org-1', bulkBody(2) as any),
    ).resolves.toHaveProperty('rows');
  });

  it('honors a posts_per_month limit override for the batch cap', async () => {
    const { service } = makePostsService({
      subscriptionService: {
        getSubscriptionByOrganizationId: vi
          .fn()
          .mockResolvedValue(
            subscription({ limitOverrides: { posts_per_month: 500 } })
          ),
      },
      postRepository: { countPostsFromDay: vi.fn().mockResolvedValue(400) },
    });

    await expect(
      service.bulkCreate('org-1', bulkBody(2) as any),
    ).resolves.toHaveProperty('rows');
  });

  it('counts an unsubscribed org from its creation anniversary', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    const ctx = makePostsService({
      subscriptionService: {
        getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(null),
        getOrganizationCreatedAt: vi
          .fn()
          .mockResolvedValue(new Date('2026-11-25T12:00:00.000Z')),
      },
      postRepository: { countPostsFromDay: vi.fn().mockResolvedValue(0) },
    });
    await ctx.service.bulkCreate('org-1', bulkBody(1) as any);
    expect(ctx.postRepository.countPostsFromDay).toHaveBeenCalledWith(
      'org-1',
      new Date('2026-12-25T12:00:00.000Z')
    );
    vi.useRealTimers();
  });

  it('falls back to STARTER when the dunning grace window has lapsed', async () => {
    const { service } = makePostsService({
      subscriptionService: {
        getSubscriptionByOrganizationId: vi
          .fn()
          .mockResolvedValue(
            subscription({
              subscriptionTier: 'TEAM',
              extraPosts: 500,
              gracePeriodEnd: new Date(Date.now() - 60 * 1000),
            })
          ),
      },
      postRepository: { countPostsFromDay: vi.fn().mockResolvedValue(150) },
    });

    await expect(
      service.bulkCreate('org-1', bulkBody(1) as any),
    ).rejects.toMatchObject({ status: 402 });
  });
});

describe('queue-producing batches enforce the remaining monthly budget', () => {
  const prev = process.env.STRIPE_PUBLISHABLE_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY;
    else process.env.STRIPE_PUBLISHABLE_KEY = prev;
  });

  const atOneRemainingPost = () => ({
    subscriptionService: {
      getSubscriptionByOrganizationId: vi.fn().mockResolvedValue({
        subscriptionTier: 'STARTER',
        createdAt: new Date(),
        totalChannels: 3,
      }),
    },
    postRepository: {
      countPostsFromDay: vi.fn().mockResolvedValue(99),
    },
  });

  const promotableDraft = (overrides: Record<string, any> = {}) => ({
    state: 'DRAFT',
    campaignId: 'campaign-1',
    approvalStatus: 'approved',
    publishDate: dayjs.utc().add(1, 'day').toDate(),
    integration: { id: 'int-1', providerIdentifier: 'x' },
    content: 'Draft text',
    image: '[]',
    settings: '{}',
    ...overrides,
  });
  const validValidation = {
    id: 'int-1',
    identifier: 'x',
    name: 'X',
    valid: true,
    settingsError: '',
    errors: true,
    emptyContent: false,
    tooLong: false,
    maximumCharacters: 280,
    characterCount: 5,
  } as any;

  const scheduledBody = (
    posts: Array<{ integrationId: string; postId?: string }>,
  ) => ({
    type: 'schedule',
    date: '2999-01-01T00:00:00.000Z',
    shortLink: false,
    tags: [],
    posts: posts.map(({ integrationId, postId }) => ({
      group: postId ? 'existing-group' : undefined,
      integration: { id: integrationId },
      settings: { __type: 'x' },
      value: [{ id: postId, content: 'Scheduled text', image: [] }],
    })),
  }) as any;

  const allowChannelCreation = (ctx: ReturnType<typeof makePostsService>) => {
    ctx.integrationManager.getSocialIntegration.mockResolvedValue({
      stripLinks: vi.fn().mockReturnValue(false),
    });
    ctx.postRepository.createOrUpdatePosts.mockImplementation(
      async (_type, _orgId, _date, posts) =>
        (posts as any[]).map((post) => ({
          posts: [{
            id: `post-${post.integration.id}`,
            state: 'QUEUE',
            integration: { providerVersion: 'v1' },
          }],
        })),
    );
    vi.spyOn(ctx.service, 'startWorkflow').mockResolvedValue(undefined);
  };

  it('rejects a multi-channel create before writing any channel', async () => {
    const { service, postRepository } = makePostsService(atOneRemainingPost());

    await expect(
      service.createPost('org-1', {
        type: 'schedule',
        date: '2999-01-01T00:00:00.000Z',
        shortLink: false,
        tags: [],
        posts: ['int-1', 'int-2'].map((id) => ({
          integration: { id },
          settings: { __type: 'x' },
          value: [{ content: 'Scheduled text', image: [] }],
        })),
      } as any, 'WEB'),
    ).rejects.toMatchObject({ status: 402 });

    expect(postRepository.createOrUpdatePosts).not.toHaveBeenCalled();
  });

  it('includes extraPosts in the effective monthly allowance', async () => {
    const ctx = makePostsService({
      subscriptionService: {
        getSubscriptionByOrganizationId: vi.fn().mockResolvedValue({
          subscriptionTier: 'STARTER',
          createdAt: new Date(),
          totalChannels: 3,
          extraPosts: 500,
        }),
      },
      postRepository: {
        countPostsFromDay: vi.fn().mockResolvedValue(150),
      },
    });
    allowChannelCreation(ctx);

    await expect(
      ctx.service.createPost(
        'org-1',
        scheduledBody([{ integrationId: 'int-1' }]),
        'WEB',
      ),
    ).resolves.toEqual([{ postId: 'post-int-1', integration: 'int-1' }]);
  });

  it('uses the STARTER cap when no subscription row exists', async () => {
    const { service } = makePostsService({
      postRepository: {
        countPostsFromDay: vi.fn().mockResolvedValue(100),
      },
    });

    await expect(
      service.createPost(
        'org-1',
        scheduledBody([{ integrationId: 'int-1' }]),
        'WEB',
      ),
    ).rejects.toMatchObject({ status: 402 });
  });

  it('does not count existing QUEUE or PUBLISHED rows as new when editing', async () => {
    const base = atOneRemainingPost();
    const ctx = makePostsService({
      ...base,
      postRepository: {
        ...base.postRepository,
        countExistingPostsByIds: vi.fn().mockResolvedValue(2),
      },
    });
    allowChannelCreation(ctx);

    await expect(
      ctx.service.createPost(
        'org-1',
        scheduledBody([
          { integrationId: 'int-1', postId: 'existing-1' },
          { integrationId: 'int-2', postId: 'existing-2' },
        ]),
        'WEB',
      ),
    ).resolves.toHaveLength(2);

    expect(ctx.postRepository.countExistingPostsByIds).toHaveBeenCalledWith(
      'org-1',
      ['existing-1', 'existing-2'],
    );
    expect(ctx.postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(1);
  });

  it('rejects an over-budget promotion before promoting any draft', async () => {
    const { service, postRepository } = makePostsService(atOneRemainingPost());
    postRepository.getPostById.mockImplementation(async (id: string) => ({
      id,
      ...promotableDraft(),
    }));
    vi.spyOn(service, 'validatePosts').mockResolvedValue([validValidation]);
    const changeStatus = vi.spyOn(service, 'changePostStatus');

    await expect(
      service.promoteDrafts('org-1', 'campaign-1', ['post-1', 'post-2']),
    ).rejects.toMatchObject({ status: 402 });

    expect(changeStatus).not.toHaveBeenCalled();
  });

  it('does not count a draft that fails scheduling validation against the budget', async () => {
    const { service, postRepository, campaignsRepository } = makePostsService(
      atOneRemainingPost(),
    );
    postRepository.getPostById.mockImplementation(async (id: string) => {
      if (id === 'past') {
        return {
          id,
          ...promotableDraft({
            publishDate: dayjs.utc().subtract(1, 'day').toDate(),
          }),
        };
      }
      return { id, ...promotableDraft() };
    });
    campaignsRepository.findById.mockResolvedValue({ id: 'campaign-1', name: 'Campaign' });
    vi.spyOn(service, 'validatePosts').mockResolvedValue([validValidation]);

    await expect(
      service.promoteDrafts('org-1', 'campaign-1', ['past', 'valid']),
    ).resolves.toEqual([
      {
        id: 'past',
        status: 'blocked',
        reason:
          'Cannot schedule a post in the past. Choose a future date before scheduling.',
      },
      { id: 'valid', status: 'promoted' },
    ]);
    expect(postRepository.countPostsFromDay).toHaveBeenCalled();
    expect(postRepository.changePostStatus).toHaveBeenCalledTimes(1);
    expect(postRepository.changePostStatus).toHaveBeenCalledWith('valid', 'QUEUE', 'org-1');
  });

  it('counts only eligible approved drafts when checking promotion budget', async () => {
    const { service, postRepository, campaignsRepository } = makePostsService(atOneRemainingPost());
    postRepository.getPostById.mockImplementation(async (id: string) => {
      if (id === 'missing') return null;
      return {
        id,
        ...promotableDraft({
          approvalStatus: id === 'eligible' ? 'approved' : 'pending',
        }),
      };
    });
    campaignsRepository.findById.mockResolvedValue({ id: 'campaign-1', name: 'Campaign' });
    vi.spyOn(service, 'validatePosts').mockResolvedValue([validValidation]);
    const changeStatus = vi.spyOn(service, 'changePostStatus').mockResolvedValue({} as any);

    await expect(
      service.promoteDrafts('org-1', 'campaign-1', ['eligible', 'pending', 'missing']),
    ).resolves.toEqual([
      { id: 'eligible', status: 'promoted' },
      { id: 'pending', status: 'blocked', reason: 'Draft must be approved before promotion' },
      { id: 'missing', status: 'not_found' },
    ]);
    expect(changeStatus).toHaveBeenCalledTimes(1);
    expect(changeStatus).toHaveBeenCalledWith('org-1', 'eligible', 'schedule');
  });

  it('promotes a draft once when its id is repeated', async () => {
    const { service, postRepository, campaignsRepository } = makePostsService({
      subscriptionService: {
        getSubscriptionByOrganizationId: vi.fn().mockResolvedValue({
          subscriptionTier: 'STARTER',
          createdAt: new Date(),
          totalChannels: 3,
        }),
      },
    });
    let state = 'DRAFT';
    postRepository.getPostById.mockImplementation(async (id: string) => ({
      id,
      ...promotableDraft({ state }),
    }));
    campaignsRepository.findById.mockResolvedValue({ id: 'campaign-1', name: 'Campaign' });
    vi.spyOn(service, 'validatePosts').mockResolvedValue([validValidation]);
    const changeStatus = vi.spyOn(service, 'changePostStatus').mockImplementation(
      async () => {
        state = 'QUEUE';
        return {} as any;
      },
    );

    await expect(
      service.promoteDrafts('org-1', 'campaign-1', ['post-1', 'post-1']),
    ).resolves.toEqual([{ id: 'post-1', status: 'promoted' }]);
    expect(changeStatus).toHaveBeenCalledTimes(1);
  });

  it('counts a duplicate promotion id once against the monthly budget', async () => {
    const { service, postRepository, campaignsRepository } = makePostsService(
      atOneRemainingPost(),
    );
    postRepository.getPostById.mockImplementation(async (id: string) => ({
      id,
      ...promotableDraft(),
    }));
    campaignsRepository.findById.mockResolvedValue({ id: 'campaign-1', name: 'Campaign' });
    vi.spyOn(service, 'validatePosts').mockResolvedValue([validValidation]);
    const changeStatus = vi.spyOn(service, 'changePostStatus').mockResolvedValue({} as any);

    await expect(
      service.promoteDrafts('org-1', 'campaign-1', ['post-1', 'post-1']),
    ).resolves.toEqual([{ id: 'post-1', status: 'promoted' }]);
    expect(changeStatus).toHaveBeenCalledTimes(1);
    expect(changeStatus).toHaveBeenCalledWith('org-1', 'post-1', 'schedule');
  });

  describe('billing window alignment', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('counts from the organization anniversary when no subscription exists', async () => {
      const ctx = makePostsService({
        subscriptionService: {
          getOrganizationCreatedAt: vi
            .fn()
            .mockResolvedValue(new Date('2026-11-25T12:00:00.000Z')),
        },
      });
      allowChannelCreation(ctx);

      await expect(
        ctx.service.createPost(
          'org-1',
          scheduledBody([{ integrationId: 'int-1' }]),
          'WEB',
        ),
      ).resolves.toEqual([{ postId: 'post-int-1', integration: 'int-1' }]);
      expect(ctx.postRepository.countPostsFromDay).toHaveBeenCalledWith(
        'org-1',
        new Date('2026-12-25T12:00:00.000Z'),
      );
    });

    it('uses STARTER limits and the organization anniversary after grace lapses', async () => {
      const ctx = makePostsService({
        subscriptionService: {
          getSubscriptionByOrganizationId: vi.fn().mockResolvedValue({
            subscriptionTier: 'PRO',
            createdAt: new Date('2026-11-01T12:00:00.000Z'),
            gracePeriodEnd: new Date('2026-12-01T12:00:00.000Z'),
          }),
          getOrganizationCreatedAt: vi
            .fn()
            .mockResolvedValue(new Date('2026-11-25T12:00:00.000Z')),
        },
        postRepository: {
          countPostsFromDay: vi.fn().mockResolvedValue(100),
        },
      });
      allowChannelCreation(ctx);

      await expect(
        ctx.service.createPost(
          'org-1',
          scheduledBody([{ integrationId: 'int-1' }]),
          'WEB',
        ),
      ).rejects.toMatchObject({ status: 402 });
      expect(ctx.postRepository.countPostsFromDay).toHaveBeenCalledWith(
        'org-1',
        new Date('2026-12-25T12:00:00.000Z'),
      );
      expect(ctx.postRepository.createOrUpdatePosts).not.toHaveBeenCalled();
    });
  });
});

describe('bulkCreate — per-provider validation + media_url import', () => {
  const FUTURE = '2999-01-01T00:00:00.000Z';
  const okValidation = [
    { identifier: 'x', name: 'My X', valid: true, settingsError: '', errors: true, emptyContent: false, tooLong: false },
  ];

  function setup(fileService: Record<string, any> = {}) {
    const ctx = makePostsService({
      integrationService: {
        getIntegrationsList: vi
          .fn()
          .mockResolvedValue([{ id: 'int-1', providerIdentifier: 'x', disabled: false, deletedAt: null }]),
      },
      fileService,
    });
    const mapSpy = vi.spyOn(ctx.service, 'mapTypeToPost').mockImplementation(async (b: any) => b);
    const validateSpy = vi.spyOn(ctx.service, 'validatePosts').mockResolvedValue(okValidation as any);
    const createSpy = vi
      .spyOn(ctx.service, 'createPost')
      .mockResolvedValue([{ postId: 'post-1', integration: 'int-1' }]);
    return { ...ctx, mapSpy, validateSpy, createSpy };
  }

  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
  });

  it('runs provider validation and reports a validation failure as the row result (no post created)', async () => {
    const { service, validateSpy, createSpy } = setup();
    validateSpy.mockResolvedValue([
      { ...okValidation[0], tooLong: true },
    ] as any);

    const { rows } = await service.bulkCreate('org-1', {
      rows: [{ content: 'hello', channels: ['int-1'], scheduleAt: FUTURE }],
    } as any);

    expect(validateSpy).toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
    expect(rows[0].success).toBe(false);
    expect(rows[0].warnings?.[0]).toContain('post is too long');
  });

  it('creates a valid row through the validated path', async () => {
    const { service, createSpy } = setup();
    const { rows } = await service.bulkCreate('org-1', {
      rows: [{ content: 'hello', channels: ['int-1'], scheduleAt: FUTURE }],
    } as any);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ success: true, postId: 'post-1' });
  });

  it('accepts a zone-less future scheduleAt on a positive-offset host', async () => {
    // Pin a positive-offset host zone: in a UTC process dayjs and dayjs.utc
    // parse a zone-less string to the same instant, so only a moved zone
    // exercises the bug. The threads pool ignores a runtime `process.env.TZ`
    // change (V8 only re-reads the zone on the main thread), so emulate an
    // Asia/Tokyo host by making the multi-argument Date constructor read
    // wall-clock components as UTC+9. `dayjs.utc` goes through Date.UTC and is
    // unaffected.
    const RealDate = Date;
    const tokyoOffsetMs = 9 * 60 * 60 * 1000;
    class TokyoHostDate extends RealDate {
      constructor(...args: any[]) {
        if (args.length >= 2) {
          const [year, month, day = 1, hour = 0, minute = 0, second = 0, ms = 0] = args;
          super(
            RealDate.UTC(year, month, day, hour, minute, second, ms) - tokyoOffsetMs
          );
        } else if (args.length === 1) {
          super(args[0] as any);
        } else {
          super();
        }
      }
    }

    vi.stubGlobal('Date', TokyoHostDate);
    try {
      const { service, createSpy } = setup();
      // Bulk import documents zone-less times as UTC. Two hours from now in UTC
      // is still in the future, but a positive-offset host parses it as nine
      // hours earlier local wall time and would reject the row as past.
      const scheduleAt = dayjs.utc().add(2, 'hour').format('YYYY-MM-DDTHH:mm:00');

      const { rows } = await service.bulkCreate('org-1', {
        rows: [{ content: 'hello', channels: ['int-1'], scheduleAt }],
      } as any);

      expect(rows[0]).toMatchObject({ success: true, postId: 'post-1' });
      expect(createSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('imports media_url into the org media library and attaches it to the post', async () => {
    const importFromUrl = vi
      .fn()
      .mockResolvedValue({ id: 'file-1', path: 'https://cdn.example/uploads/a.png', type: 'image' });
    const { service, createSpy } = setup({ importFromUrl });

    const { rows } = await service.bulkCreate('org-1', {
      rows: [
        {
          content: 'hello',
          channels: ['int-1'],
          scheduleAt: FUTURE,
          mediaUrl: 'https://images.example.com/a.png',
        },
      ],
    } as any);

    expect(importFromUrl).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ url: 'https://images.example.com/a.png' }),
    );
    const body = createSpy.mock.calls[0][1] as any;
    expect(body.posts[0].value[0].image).toEqual([
      { id: 'file-1', path: 'https://cdn.example/uploads/a.png' },
    ]);
    expect(rows[0].success).toBe(true);
  });

  it('fails the row (no fetch, no post) for a non-https or private media_url', async () => {
    const importFromUrl = vi.fn();
    const { service, createSpy } = setup({ importFromUrl });

    const { rows } = await service.bulkCreate('org-1', {
      rows: [
        { content: 'a', channels: ['int-1'], scheduleAt: FUTURE, mediaUrl: 'http://example.com/a.png' },
        { content: 'b', channels: ['int-1'], scheduleAt: FUTURE, mediaUrl: 'https://127.0.0.1/a.png' },
      ],
    } as any);

    expect(importFromUrl).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
    for (const r of rows) {
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/media_url/);
    }
  });

  it('fails the row with the download error when the media import fails', async () => {
    const { HttpException } = await import('@nestjs/common');
    const importFromUrl = vi
      .fn()
      .mockRejectedValue(new HttpException('File type not allowed: text/html', 415));
    const { service, createSpy } = setup({ importFromUrl });

    const { rows } = await service.bulkCreate('org-1', {
      rows: [{ content: 'a', channels: ['int-1'], scheduleAt: FUTURE, mediaUrl: 'https://example.com/page' }],
    } as any);

    expect(createSpy).not.toHaveBeenCalled();
    expect(rows[0].success).toBe(false);
    expect(rows[0].error).toContain('File type not allowed: text/html');
  });

  it('rejects an audio media_url (removing the imported file) — posts take images/video only', async () => {
    const importFromUrl = vi
      .fn()
      .mockResolvedValue({ id: 'file-2', path: 'https://cdn.example/a.mp3', type: 'audio' });
    const deleteFile = vi.fn().mockResolvedValue(undefined);
    const { service, createSpy } = setup({ importFromUrl, deleteFile });

    const { rows } = await service.bulkCreate('org-1', {
      rows: [{ content: 'a', channels: ['int-1'], scheduleAt: FUTURE, mediaUrl: 'https://example.com/a.mp3' }],
    } as any);

    expect(deleteFile).toHaveBeenCalledWith('org-1', 'file-2');
    expect(createSpy).not.toHaveBeenCalled();
    expect(rows[0].success).toBe(false);
    expect(rows[0].error).toMatch(/image or video/);
  });

  it.each([
    ['https://example.com/clip.mov', 'https://cdn.example/clip.mov', 'video'],
    ['https://example.com/clip.webm', 'https://cdn.example/clip.webm', 'video'],
    ['https://example.com/image.avif', 'https://cdn.example/image.avif', 'image'],
    ['https://example.com/cover.tiff', 'https://cdn.example/cover.tiff', 'image'],
  ])(
    'rejects the non-postable media_url %s with a row error and removes the import',
    async (mediaUrl, storedPath, type) => {
      const importFromUrl = vi
        .fn()
        .mockResolvedValue({ id: 'file-3', path: storedPath, type });
      const deleteFile = vi.fn().mockResolvedValue(undefined);
      const { service, createSpy } = setup({ importFromUrl, deleteFile });

      const { rows } = await service.bulkCreate('org-1', {
        rows: [{ content: 'a', channels: ['int-1'], scheduleAt: FUTURE, mediaUrl }],
      } as any);

      expect(deleteFile).toHaveBeenCalledWith('org-1', 'file-3');
      expect(createSpy).not.toHaveBeenCalled();
      expect(rows[0].success).toBe(false);
      expect(rows[0].error).toMatch(/supported image or video/);
      expect(rows[0].error).toContain('mp4');
    },
  );

  it.each([
    ['https://example.com/CLIP.MP4', 'https://cdn.example/CLIP.MP4'],
    ['https://example.com/PHOTO.JPG', 'https://cdn.example/PHOTO.JPG'],
  ])('accepts the postable media_url %s case-insensitively', async (mediaUrl, storedPath) => {
    const importFromUrl = vi
      .fn()
      .mockResolvedValue({ id: 'file-4', path: storedPath, type: 'image' });
    const { service, createSpy } = setup({ importFromUrl });

    const { rows } = await service.bulkCreate('org-1', {
      rows: [{ content: 'a', channels: ['int-1'], scheduleAt: FUTURE, mediaUrl }],
    } as any);

    expect(importFromUrl).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ url: mediaUrl }),
    );
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(rows[0].success).toBe(true);
  });

  it('accepts a media_url without a file extension when the stored file is postable', async () => {
    const importFromUrl = vi
      .fn()
      .mockResolvedValue({ id: 'file-6', path: 'https://cdn.example/uploads/abc.jpg', type: 'image' });
    const { service, createSpy } = setup({ importFromUrl });

    const { rows } = await service.bulkCreate('org-1', {
      rows: [
        { content: 'a', channels: ['int-1'], scheduleAt: FUTURE, mediaUrl: 'https://images.example.com/photo?id=42' },
      ],
    } as any);

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(rows[0].success).toBe(true);
  });

  it('rejects an imported file whose sniffed stored extension is not postable', async () => {
    const importFromUrl = vi
      .fn()
      .mockResolvedValue({ id: 'file-5', path: 'https://cdn.example/mislabeled.mov', type: 'video' });
    const deleteFile = vi.fn().mockResolvedValue(undefined);
    const { service, createSpy } = setup({ importFromUrl, deleteFile });

    const { rows } = await service.bulkCreate('org-1', {
      rows: [{ content: 'a', channels: ['int-1'], scheduleAt: FUTURE, mediaUrl: 'https://example.com/mislabeled.png' }],
    } as any);

    expect(deleteFile).toHaveBeenCalledWith('org-1', 'file-5');
    expect(createSpy).not.toHaveBeenCalled();
    expect(rows[0].success).toBe(false);
    expect(rows[0].error).toMatch(/supported image or video/);
  });

  it('removes the imported media when every channel in the row fails validation', async () => {
    const importFromUrl = vi
      .fn()
      .mockResolvedValue({ id: 'file-3', path: 'https://cdn.example/a.png', type: 'image' });
    const deleteFile = vi.fn().mockResolvedValue(undefined);
    const { service, validateSpy, createSpy } = setup({ importFromUrl, deleteFile });
    validateSpy.mockResolvedValue([{ ...okValidation[0], tooLong: true }] as any);

    const { rows } = await service.bulkCreate('org-1', {
      rows: [
        { content: 'a', channels: ['int-1'], scheduleAt: FUTURE, mediaUrl: 'https://example.com/a.png' },
      ],
    } as any);

    expect(createSpy).not.toHaveBeenCalled();
    expect(rows[0].success).toBe(false);
    expect(deleteFile).toHaveBeenCalledWith('org-1', 'file-3');
  });

  it('still rejects a past schedule date before any media is fetched', async () => {
    const importFromUrl = vi.fn();
    const { service } = setup({ importFromUrl });
    const { rows } = await service.bulkCreate('org-1', {
      rows: [{ content: 'a', channels: ['int-1'], scheduleAt: '2000-01-01T00:00:00.000Z', mediaUrl: 'https://example.com/a.png' }],
    } as any);
    expect(importFromUrl).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ success: false, error: 'Cannot schedule a post in the past' });
  });
});

describe('1.6 — UTM not applied to already-shortened URLs', () => {
  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
  });

  it('leaves a short-domain URL untouched and applies UTM to raw URLs', async () => {
    const { service } = makePostsService({
      shortLinkService: {
        shouldShortlink: vi.fn().mockResolvedValue({ ask: false, domain: 'short.io' }),
      },
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({ utmEnabled: true, name: 'My Campaign' }),
      },
    });

    const [out] = await (service as any)._appendUtmToMessages(
      ['Read https://short.io/abc and https://example.com/page.'],
      'camp-1',
      'org-1',
      'x',
    );

    expect(out).toContain('https://short.io/abc');
    expect(out).not.toContain('short.io/abc?');
    expect(out).not.toContain('short.io/abc&');
    expect(out).toContain('utm_campaign=my-campaign');
    // Raw URL tagged; trailing '.' preserved outside the query string.
    expect(out).toMatch(/example\.com\/page\?utm_campaign=my-campaign[^.\s]*\.$/);
  });

  it('keeps commas and closing parentheses outside the tagged URL', async () => {
    const { service } = makePostsService({
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({ utmEnabled: true, name: 'My Campaign' }),
      },
    });

    const [out] = await (service as any)._appendUtmToMessages(
      ['Read https://example.com/promo, and (https://example.com/promo).'],
      'camp-1',
      'org-1',
      'x',
    );

    expect(out).toBe(
      'Read https://example.com/promo?utm_campaign=my-campaign&utm_source=x&utm_medium=social, and (https://example.com/promo?utm_campaign=my-campaign&utm_source=x&utm_medium=social).',
    );
  });

  it('applies UTM when the short domain appears only in a long URL query', async () => {
    const { service } = makePostsService({
      shortLinkService: {
        shouldShortlink: vi.fn().mockResolvedValue({ ask: false, domain: 'short.io' }),
      },
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({ utmEnabled: true, name: 'My Campaign' }),
      },
    });
    const url = 'https://example.com/redirect?target=https://short.io/example';

    const [out] = await (service as any)._appendUtmToMessages(
      [`Read ${url}`], 'camp-1', 'org-1', 'x',
    );

    expect(out).toBe(
      `Read ${url}&utm_campaign=my-campaign&utm_source=x&utm_medium=social`,
    );
  });

  it('puts query parameters before the fragment', async () => {
    const { service } = makePostsService({
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({ utmEnabled: true, name: 'My Campaign' }),
      },
    });

    const [out] = await (service as any)._appendUtmToMessages(
      ['Install: https://example.com/guide#install'],
      'camp-1',
      'org-1',
      'x',
    );

    expect(out).toBe(
      'Install: https://example.com/guide?utm_campaign=my-campaign&utm_source=x&utm_medium=social#install'
    );
  });

  it('tags URLs whose path or unrelated query merely contains utm_campaign', async () => {
    const { service } = makePostsService({
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({ utmEnabled: true, name: 'My Campaign' }),
      },
    });

    const [out] = await (service as any)._appendUtmToMessages(
      [
        'See https://example.com/blog/utm_campaign-guide and https://example.com/page?notutm_campaign=1',
      ],
      'camp-1',
      'org-1',
      'x',
    );

    expect(out).toContain(
      'https://example.com/blog/utm_campaign-guide?utm_campaign=my-campaign&utm_source=x&utm_medium=social'
    );
    expect(out).toContain(
      'https://example.com/page?notutm_campaign=1&utm_campaign=my-campaign&utm_source=x&utm_medium=social'
    );
  });

  it('does not add a second utm_campaign to a URL already tagged in its query', async () => {
    const { service } = makePostsService({
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({ utmEnabled: true, name: 'My Campaign' }),
      },
    });
    const url = 'https://example.com/guide?utm_campaign=existing&page=2#install';

    const [out] = await (service as any)._appendUtmToMessages(
      [`Read ${url}.`],
      'camp-1',
      'org-1',
      'x',
    );

    expect(out).toBe(`Read ${url}.`);
  });
});

describe('1.7 — reject scheduling in the past', () => {
  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
  });

  it('validateAndCreatePost rejects a schedule with a past date', async () => {
    const { service } = makePostsService();
    const past = '2000-01-01T00:00:00.000Z';
    vi.spyOn(service, 'mapTypeToPost').mockResolvedValue({
      type: 'schedule',
      date: past,
      posts: [],
    } as any);

    await expect(
      service.validateAndCreatePost('org-1', { type: 'schedule', date: past }, 'WEB' as any),
    ).rejects.toThrow('Cannot schedule a post in the past');
  });
});

describe('post creation idempotency', () => {
  const FUTURE = '2999-01-01T00:00:00.000Z';
  const body = () => ({
    type: 'schedule',
    date: FUTURE,
    shortLink: false,
    tags: [],
    posts: [
      {
        integration: { id: 'int-1' },
        settings: { __type: 'x' },
        value: [{ content: 'hello', image: [] }],
      },
    ],
  });

  let store: Map<string, string>;

  /**
   * Minimal NX/EX Redis: SET with NX only succeeds for an absent key; the
   * implementation stores the raw string so GET replays the completed record.
   */
  function fakeRedis() {
    store = new Map();
    vi.mocked(ioRedis.set).mockImplementation((async (
      key: string,
      value: string,
      ...args: any[]
    ) => {
      if (args.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }) as any);
    vi.mocked(ioRedis.get).mockImplementation((async (key: string) =>
      store.get(key) ?? null) as any);
    vi.mocked(ioRedis.del).mockImplementation((async (key: string) =>
      store.delete(key) ? 1 : 0) as any);
  }

  function setup() {
    const ctx = makePostsService({
      postRepository: {
        createOrUpdatePosts: vi.fn().mockResolvedValue([
          {
            posts: [
              {
                id: 'post-1',
                state: 'QUEUE',
                integration: {
                  id: 'int-1',
                  providerIdentifier: 'x',
                  providerVersion: 'v1',
                },
              },
            ],
          },
        ]),
      },
      integrationManager: {
        getSocialIntegration: vi.fn().mockResolvedValue({}),
      },
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({ id: 'campaign-1', utmEnabled: false }),
      },
    });
    vi.spyOn(ctx.service, 'mapTypeToPost').mockImplementation(async (b: any) => b);
    vi.spyOn(ctx.service, 'validatePosts').mockResolvedValue([] as any);
    const startSpy = vi
      .spyOn(ctx.service, 'startWorkflow')
      .mockResolvedValue(undefined);
    return { ...ctx, startSpy };
  }

  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
    fakeRedis();
  });

  afterEach(() => {
    vi.mocked(ioRedis.set).mockReset();
    vi.mocked(ioRedis.get).mockReset();
    vi.mocked(ioRedis.del).mockReset();
  });

  it('replays the first result for a repeated key without creating or starting the workflow again', async () => {
    const { service, postRepository, startSpy } = setup();

    const first = await service.validateAndCreatePost(
      'org-1',
      body(),
      'WEB' as any,
      false,
      'user-1',
      'key-1'
    );
    const second = await service.validateAndCreatePost(
      'org-1',
      body(),
      'WEB' as any,
      false,
      'user-1',
      'key-1'
    );

    expect(first).toEqual([{ postId: 'post-1', integration: 'int-1' }]);
    expect(second).toEqual(first);
    expect(postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  it('uses a short TTL for the in-flight claim and the full TTL for the completed result', async () => {
    const { service } = setup();

    await service.validateAndCreatePost(
      'org-1',
      body(),
      'WEB' as any,
      false,
      'user-1',
      'key-1'
    );

    const setCalls = vi.mocked(ioRedis.set).mock.calls;
    // A crashed create must stop blocking the key after 15 minutes, not 24h.
    expect(setCalls[0].slice(2)).toEqual(['EX', 900, 'NX']);
    expect(setCalls[1].slice(2)).toEqual(['EX', 86400]);
  });

  it('scopes the key to the organization', async () => {
    const { service, postRepository } = setup();

    await service.validateAndCreatePost('org-1', body(), 'WEB' as any, false, 'u', 'key-1');
    await service.validateAndCreatePost('org-2', body(), 'WEB' as any, false, 'u', 'key-1');

    expect(postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(2);
  });

  it('rejects reusing a key for a different payload', async () => {
    const { service, postRepository } = setup();
    await service.validateAndCreatePost('org-1', body(), 'WEB' as any, false, 'u', 'key-1');

    await expect(
      service.validateAndCreatePost(
        'org-1',
        { ...body(), date: '2999-02-01T00:00:00.000Z' },
        'WEB' as any,
        false,
        'u',
        'key-1'
      )
    ).rejects.toThrow('different post');
    expect(postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(1);
  });

  it('rejects the same key when only the generated group id changed', async () => {
    const { service, postRepository } = setup();
    const first = body();
    const retried = body();
    (retried.posts[0] as any).group = 'a-different-generated-group';

    await service.validateAndCreatePost('org-1', first, 'WEB' as any, false, 'u', 'key-1');

    await expect(
      service.validateAndCreatePost('org-1', retried, 'WEB' as any, false, 'u', 'key-1')
    ).rejects.toThrow('different post');
    expect(postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(1);
  });

  it('releases the key when the create fails so the retry can run', async () => {
    const { service, postRepository } = setup();
    postRepository.createOrUpdatePosts.mockRejectedValueOnce(new Error('db down'));

    await expect(
      service.validateAndCreatePost('org-1', body(), 'WEB' as any, false, 'u', 'key-1')
    ).rejects.toThrow('db down');

    const result = await service.validateAndCreatePost(
      'org-1',
      body(),
      'WEB' as any,
      false,
      'u',
      'key-1'
    );
    expect(result).toEqual([{ postId: 'post-1', integration: 'int-1' }]);
    expect(postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(2);
  });

  it('returns 409 while the first request is still in flight', async () => {
    const { service } = setup();
    // A concurrent first request has claimed the key but not completed yet.
    store.set(
      'idem:posts:org-1:key-1',
      JSON.stringify({
        status: 'pending',
        fingerprint: createHash('sha256')
          .update(JSON.stringify(body()))
          .digest('hex'),
      })
    );

    await expect(
      service.validateAndCreatePost('org-1', body(), 'WEB' as any, false, 'u', 'key-1')
    ).rejects.toMatchObject({ status: 409 });
  });

  it('fails open when Redis is unavailable', async () => {
    const { service, postRepository } = setup();
    vi.mocked(ioRedis.set).mockRejectedValue(new Error('redis down'));

    await service.validateAndCreatePost('org-1', body(), 'WEB' as any, false, 'u', 'key-1');
    await service.validateAndCreatePost('org-1', body(), 'WEB' as any, false, 'u', 'key-1');

    expect(postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(2);
  });

  describe('KAN-735 — campaign drafts', () => {
    const draftBody = () => ({ ...body(), type: 'draft', campaignId: 'campaign-1' });
    const createDraft = (
      service: PostsService,
      rawBody = draftBody(),
      idempotencyKey = 'key-1'
    ) =>
      service.validateAndCreatePost(
        'org-1',
        rawBody,
        'WEB' as any,
        false,
        'user-1',
        idempotencyKey,
        'campaign-drafts'
      );

    it('replays the first draft for a repeated key without creating again', async () => {
      const { service, postRepository } = setup();

      const first = await createDraft(service);
      const second = await createDraft(service);

      expect(second).toEqual(first);
      expect(postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(1);
      expect(ioRedis.set).toHaveBeenCalledWith(
        'idem:campaign-drafts:org-1:key-1',
        expect.stringContaining('"status":"pending"'),
        'EX',
        900,
        'NX'
      );
    });

    it('rejects reusing a campaign-draft key for a different body', async () => {
      const { service, postRepository } = setup();
      await createDraft(service);

      await expect(
        createDraft(service, { ...draftBody(), date: '2999-02-01T00:00:00.000Z' })
      ).rejects.toMatchObject({ status: 409 });
      expect(postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(1);
    });

    it('returns 409 while the same campaign draft is still being created', async () => {
      const { service, postRepository } = setup();
      store.set(
        'idem:campaign-drafts:org-1:key-1',
        JSON.stringify({
          status: 'pending',
          fingerprint: createHash('sha256')
            .update(JSON.stringify(draftBody()))
            .digest('hex'),
        })
      );

      await expect(createDraft(service)).rejects.toMatchObject({ status: 409 });
      expect(postRepository.createOrUpdatePosts).not.toHaveBeenCalled();
    });
  });
});

describe('published post edit restrictions and metadata', () => {
  const updateBody = {
    type: 'update',
    date: '2024-01-15T12:00:00.000Z',
    shortLink: false,
    tags: [],
    posts: [
      {
        group: 'group-1',
        integration: { id: 'int-1' },
        settings: {},
        value: [{ id: 'post-1', content: 'Changed', image: [] }],
      },
    ],
  } as any;

  it('rejects a composer update for a group containing a published post before validation or mutation', async () => {
    const { service, postRepository } = makePostsService();
    vi.spyOn(service, 'mapTypeToPost').mockResolvedValue(updateBody);
    const validateSpy = vi.spyOn(service, 'validatePosts');
    const createSpy = vi.spyOn(service, 'createPost');
    postRepository.hasPublishedPostForUpdate.mockResolvedValue(true);

    await expect(service.validateAndCreatePost('org-1', updateBody, 'WEB')).rejects.toMatchObject({
      status: 400,
    });
    expect(postRepository.hasPublishedPostForUpdate).toHaveBeenCalledWith(
      'org-1',
      ['post-1'],
      ['group-1']
    );
    expect(validateSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('keeps composer updates available for non-published groups', async () => {
    const { service, postRepository } = makePostsService();
    vi.spyOn(service, 'mapTypeToPost').mockResolvedValue(updateBody);
    vi.spyOn(service, 'validatePosts').mockResolvedValue([]);
    const createSpy = vi.spyOn(service, 'createPost').mockResolvedValue([]);

    await service.validateAndCreatePost('org-1', updateBody, 'WEB');

    expect(postRepository.hasPublishedPostForUpdate).toHaveBeenCalled();
    expect(createSpy).toHaveBeenCalled();
  });

  it('updates only campaign and validated tag metadata for the group', async () => {
    const { service, postRepository, campaignsRepository } = makePostsService();
    campaignsRepository.findById.mockResolvedValue({ id: 'campaign-1' });
    postRepository.getTags.mockResolvedValue([
      { id: 'tag-1', name: 'Launch' },
      { id: 'tag-2', name: 'Evergreen' },
    ]);

    await expect(
      service.updatePostMetadata('org-1', 'post-1', {
        campaignId: 'campaign-1',
        tags: [
          { value: 'Launch', label: 'Launch' },
          { value: 'Evergreen', label: 'Evergreen' },
        ],
      })
    ).resolves.toEqual({ success: true, group: 'group-1', channels: 1 });
    expect(postRepository.updatePostMetadata).toHaveBeenCalledWith(
      'org-1',
      'post-1',
      'campaign-1',
      ['tag-1', 'tag-2']
    );
  });

  it('allows clearing campaign and tags without changing delivery fields', async () => {
    const { service, postRepository } = makePostsService();

    await service.updatePostMetadata('org-1', 'post-1', { campaignId: null, tags: [] });

    expect(postRepository.updatePostMetadata).toHaveBeenCalledWith(
      'org-1',
      'post-1',
      null,
      []
    );
  });

  it('rejects a foreign campaign or unknown tag before writing metadata', async () => {
    const { service, postRepository, campaignsRepository } = makePostsService();
    campaignsRepository.findById.mockResolvedValue(null);
    await expect(
      service.updatePostMetadata('org-1', 'post-1', { campaignId: 'foreign' })
    ).rejects.toMatchObject({ status: 404 });
    expect(postRepository.updatePostMetadata).not.toHaveBeenCalled();

    await expect(
      service.updatePostMetadata('org-1', 'post-1', {
        tags: [{ value: 'Missing', label: 'Missing' }],
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(postRepository.updatePostMetadata).not.toHaveBeenCalled();
  });

  it('returns 404 when the post group no longer exists', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.updatePostMetadata.mockResolvedValue(null);

    await expect(
      service.updatePostMetadata('org-1', 'missing', { campaignId: null })
    ).rejects.toMatchObject({ status: 404, message: 'Post not found' });
  });
});

describe('4.1b — changeDate guards', () => {
  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
    vi.mocked(inngest.send).mockResolvedValue(undefined);
  });

  it('throws Post not found for an unknown id', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue(null);

    await expect(service.changeDate('org-1', 'nope', '2030-01-01', 'schedule')).rejects.toThrow(
      'Post not found',
    );
  });

  it('rejects rescheduling an already-published post before any mutation', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state: 'PUBLISHED',
      integration: { providerIdentifier: 'x' },
    });
    const startSpy = vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);

    await expect(
      service.changeDate('org-1', 'p1', '2030-01-01', 'schedule')
    ).rejects.toThrow('Published posts cannot be rescheduled; duplicate the post instead');

    expect(postRepository.changeDate).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('reschedules a held recurring series without re-queuing its published root', async () => {
    const publishDate = new Date('2030-01-01T00:00:00.000Z');
    const { service, postRepository, notificationService } = makePostsService({
      postRepository: {
        changeHeldRepeatDate: vi.fn().mockResolvedValue({ publishDate }),
      },
    });
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state: 'PUBLISHED',
      pausedAt: new Date('2026-01-01'),
      intervalInDays: 7,
      integration: { providerIdentifier: 'x', providerVersion: 'v1' },
    });
    const startSpy = vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);
    const repeatSpy = vi
      .spyOn(service, 'startRepeatWorkflow')
      .mockResolvedValue(undefined);

    await service.changeDate('org-1', 'p1', '2030-01-01', 'schedule');

    expect(postRepository.changeHeldRepeatDate).toHaveBeenCalledWith(
      'org-1',
      'p1',
      '2030-01-01'
    );
    expect(repeatSpy).toHaveBeenCalledWith(
      'x',
      'p1',
      'org-1',
      publishDate.toISOString(),
      'v1'
    );
    expect(startSpy).not.toHaveBeenCalled();
    expect(postRepository.markPostPaused).not.toHaveBeenCalled();
    expect(notificationService.notifyPostRescheduleFailure).not.toHaveBeenCalled();
  });

  it('re-holds the series and records a durable notice when the repeat restart fails', async () => {
    const publishDate = new Date('2030-01-01T00:00:00.000Z');
    const { service, postRepository, notificationService } = makePostsService({
      postRepository: {
        changeHeldRepeatDate: vi.fn().mockResolvedValue({ publishDate }),
      },
    });
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state: 'PUBLISHED',
      pausedAt: new Date('2026-01-01'),
      intervalInDays: 7,
      integration: { providerIdentifier: 'x', providerVersion: 'v1' },
    });
    const errorSpy = vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
    vi.spyOn(service, 'startRepeatWorkflow').mockRejectedValue(
      new Error('inngest down')
    );

    await expect(
      service.changeDate('org-1', 'p1', '2030-01-01', 'schedule')
    ).rejects.toThrow('inngest down');

    expect(postRepository.markPostPaused).toHaveBeenCalledWith(
      'p1',
      'org-1',
      expect.any(Date)
    );
    expect(notificationService.notifyPostRescheduleFailure).toHaveBeenCalledWith(
      'org-1',
      'p1'
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to restart recurring series for rescheduled post p1'
      ),
      PostsService.name
    );
  });

  it('still re-holds the series when recording the failure notice fails', async () => {
    const publishDate = new Date('2030-01-01T00:00:00.000Z');
    const { service, postRepository, notificationService } = makePostsService({
      postRepository: {
        changeHeldRepeatDate: vi.fn().mockResolvedValue({ publishDate }),
      },
      notificationService: {
        notifyPostRescheduleFailure: vi
          .fn()
          .mockRejectedValue(new Error('notifications down')),
      },
    });
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state: 'PUBLISHED',
      pausedAt: new Date('2026-01-01'),
      intervalInDays: 7,
      integration: { providerIdentifier: 'x', providerVersion: 'v1' },
    });
    const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
    vi.spyOn(service, 'startRepeatWorkflow').mockRejectedValue(
      new Error('inngest down')
    );

    await expect(
      service.changeDate('org-1', 'p1', '2030-01-01', 'schedule')
    ).rejects.toThrow('inngest down');

    expect(postRepository.markPostPaused).toHaveBeenCalledWith(
      'p1',
      'org-1',
      expect.any(Date)
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to record reschedule-failure notification for post p1'
      ),
      PostsService.name
    );
  });

  it('KAN-635 — a held post with a negative interval is not a recurring series', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state: 'PUBLISHED',
      pausedAt: new Date('2026-01-01'),
      intervalInDays: -3,
      integration: { providerIdentifier: 'x', providerVersion: 'v1' },
    });
    const startSpy = vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);
    const repeatSpy = vi
      .spyOn(service, 'startRepeatWorkflow')
      .mockResolvedValue(undefined);

    await expect(
      service.changeDate('org-1', 'p1', '2030-01-01', 'schedule')
    ).rejects.toThrow('Published posts cannot be rescheduled; duplicate the post instead');

    expect(postRepository.changeDate).not.toHaveBeenCalled();
    expect(repeatSpy).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('carries the resumed schedule as the occurrence cursor', async () => {
    const { service } = makePostsService();
    const scheduledAt = '2030-01-08T00:00:00.000Z';

    await service.startRepeatWorkflow('x', 'p1', 'org-1', scheduledAt, 'v1');

    expect(inngest.send).toHaveBeenCalledTimes(1);
    expect(inngest.send).toHaveBeenCalledWith([
      { name: 'post/cancel', data: { postId: 'p1' } },
      {
        name: 'post/publish',
        data: {
          postId: 'p1',
          organizationId: 'org-1',
          taskQueue: 'x',
          maxConcurrentJob: 1,
          postNow: true,
          repeat: true,
          scheduledAt,
          occurrenceDate: scheduledAt,
          repeatGeneration: 1,
        },
        id: expect.stringMatching(/^post_p1_resume_/),
      },
    ]);
  });

  it('allows a draft drop to assign a date without a channel or publish event', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'draft-1',
      state: 'DRAFT',
      integration: null,
    });
    const startSpy = vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);

    await service.changeDate('org-1', 'draft-1', '2030-01-01', 'schedule');

    expect(postRepository.changeDate).toHaveBeenCalledWith(
      'org-1',
      'draft-1',
      '2030-01-01',
      true,
      'schedule',
      false
    );
    expect(startSpy).toHaveBeenCalledWith(
      undefined,
      'draft-1',
      'org-1',
      'DRAFT',
      undefined
    );
  });

  it('rejects rescheduling a post while its publish run is in flight', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state: 'PUBLISHING',
      integration: { providerIdentifier: 'x' },
    });
    const startSpy = vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);

    await expect(
      service.changeDate('org-1', 'p1', '2030-01-01', 'schedule')
    ).rejects.toThrow('This post is currently being published; try again in a moment');

    expect(postRepository.changeDate).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('allows a date-only update for an already-published post', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state: 'PUBLISHED',
      integration: { providerIdentifier: 'x' },
    });
    const startSpy = vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);

    await service.changeDate('org-1', 'p1', '2030-01-01', 'update');

    expect(postRepository.changeDate).toHaveBeenCalledWith(
      'org-1',
      'p1',
      '2030-01-01',
      false,
      'update',
      true
    );
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('returns 400 when the post changes state before the conditional write', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state: 'QUEUE',
      integration: { providerIdentifier: 'x' },
    });
    postRepository.changeDate.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Record not found', {
        code: 'P2025',
        clientVersion: '6.5.0',
      })
    );
    const startSpy = vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);

    await expect(
      service.changeDate('org-1', 'p1', '2030-01-01', 'schedule')
    ).rejects.toMatchObject({
      status: 400,
      message:
        'This post is already published or being published; it cannot be rescheduled',
    });
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('logs and resolves when restarting the workflow fails', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostById.mockResolvedValue({
      id: 'p1',
      state: 'QUEUE',
      integration: { providerIdentifier: 'x' },
    });
    const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(service, 'startWorkflow').mockRejectedValue(
      new Error('inngest down')
    );

    await expect(
      service.changeDate('org-1', 'p1', '2030-01-01', 'schedule')
    ).resolves.toEqual({ date: '2030-01-01' });

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to re-emit post/publish for rescheduled post p1'
      ),
      PostsService.name
    );
  });
});

describe('changeGroupDate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const roots = () => [
    {
      id: 'p1',
      state: 'QUEUE',
      integration: { providerIdentifier: 'instagram', providerVersion: 'v1' },
    },
    {
      id: 'p2',
      state: 'DRAFT',
      integration: { providerIdentifier: 'facebook', providerVersion: 'v1' },
    },
  ];

  it('rejects an unknown or inaccessible group before writing', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostRootsByGroup.mockResolvedValue([]);
    const startSpy = vi.spyOn(service, 'startWorkflow');

    await expect(
      service.changeGroupDate('org-1', 'missing', '2030-01-01', 'schedule')
    ).rejects.toThrow('Post not found');
    expect(postRepository.changeGroupDate).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it.each(['update', 'schedule'] as const)(
    'rejects an imported group for %s before writing (KAN-472)',
    async (action) => {
      const { service, postRepository } = makePostsService();
      postRepository.getPostRootsByGroup.mockResolvedValue([
        roots()[1],
        { ...roots()[0], state: 'PUBLISHED', creationMethod: 'IMPORT' },
      ]);
      const startSpy = vi.spyOn(service, 'startWorkflow');

      await expect(
        service.changeGroupDate('org-1', 'group-1', '2030-01-01', action)
      ).rejects.toThrow('Imported posts are read-only');
      expect(postRepository.changeGroupDate).not.toHaveBeenCalled();
      expect(startSpy).not.toHaveBeenCalled();
    }
  );

  it('rejects the whole group when scheduling any published root', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostRootsByGroup.mockResolvedValue([
      roots()[0],
      { ...roots()[1], state: 'PUBLISHED' },
    ]);
    const startSpy = vi.spyOn(service, 'startWorkflow');

    await expect(
      service.changeGroupDate('org-1', 'group-1', '2030-01-01', 'schedule')
    ).rejects.toThrow('Cannot reschedule a published post');
    expect(postRepository.changeGroupDate).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('rejects the whole group when any root is already publishing', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostRootsByGroup.mockResolvedValue([
      roots()[0],
      { ...roots()[1], state: 'PUBLISHING' },
    ]);
    const startSpy = vi.spyOn(service, 'startWorkflow');

    await expect(
      service.changeGroupDate('org-1', 'group-1', '2030-01-01', 'schedule')
    ).rejects.toThrow('currently being published');
    expect(postRepository.changeGroupDate).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('rejects incomplete non-drafts before writing', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostRootsByGroup.mockResolvedValue([
      { id: 'p1', state: 'QUEUE', integration: null },
    ]);

    await expect(
      service.changeGroupDate('org-1', 'group-1', '2030-01-01', 'schedule')
    ).rejects.toThrow('All posts must have an integration id');
    expect(postRepository.changeGroupDate).not.toHaveBeenCalled();
  });

  it('updates every root before starting any workflows', async () => {
    const { service, postRepository } = makePostsService();
    const posts = roots();
    const order: string[] = [];
    postRepository.getPostRootsByGroup.mockResolvedValue(posts);
    postRepository.changeGroupDate.mockImplementation(async () => {
      order.push('write');
      return posts;
    });
    const startSpy = vi.spyOn(service, 'startWorkflow').mockImplementation(
      async (provider: string, postId: string) => {
        order.push(`workflow:${postId}`);
      }
    );

    await service.changeGroupDate('org-1', 'group-1', '2030-01-01', 'schedule');

    expect(order).toEqual(['write', 'workflow:p1', 'workflow:p2']);
    expect(postRepository.changeGroupDate).toHaveBeenCalledWith(
      'org-1',
      posts,
      '2030-01-01',
      'schedule'
    );
    expect(startSpy).toHaveBeenNthCalledWith(
      1,
      'instagram',
      'p1',
      'org-1',
      'QUEUE',
      'v1'
    );
    expect(startSpy).toHaveBeenNthCalledWith(
      2,
      'facebook',
      'p2',
      'org-1',
      'DRAFT',
      'v1'
    );
  });

  it('does not start workflows for updates or incomplete drafts', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostRootsByGroup.mockResolvedValue([
      { id: 'p1', state: 'PUBLISHED', integration: null },
    ]);
    const startSpy = vi.spyOn(service, 'startWorkflow');

    await service.changeGroupDate('org-1', 'group-1', '2030-01-01', 'update');
    expect(startSpy).not.toHaveBeenCalled();

    postRepository.getPostRootsByGroup.mockResolvedValue([
      { id: 'p2', state: 'DRAFT', integration: null },
    ]);
    await service.changeGroupDate('org-1', 'group-1', '2030-01-01', 'schedule');
    expect(startSpy).not.toHaveBeenCalled();
    expect(postRepository.changeGroupDate).toHaveBeenCalledTimes(2);
  });

  it('returns 400 and starts no workflows when a root is claimed before the write', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostRootsByGroup.mockResolvedValue(roots());
    postRepository.changeGroupDate.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Record not found', {
        code: 'P2025',
        clientVersion: '6.5.0',
      })
    );
    const startSpy = vi.spyOn(service, 'startWorkflow');

    await expect(
      service.changeGroupDate('org-1', 'group-1', '2030-01-01', 'schedule')
    ).rejects.toMatchObject({
      status: 400,
      message:
        'This post is already published or being published; it cannot be rescheduled',
    });
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('starts no workflows when the group transaction fails', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostRootsByGroup.mockResolvedValue(roots());
    postRepository.changeGroupDate.mockRejectedValue(new Error('write failed'));
    const startSpy = vi.spyOn(service, 'startWorkflow');

    await expect(
      service.changeGroupDate('org-1', 'group-1', '2030-01-01', 'schedule')
    ).rejects.toThrow('write failed');
    expect(startSpy).not.toHaveBeenCalled();
  });
});

describe('1.4 — schedule-per-day counts + gap suppression', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-06-11T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns day counts and gaps for empty days when org posts >=1/day', async () => {
    const { service, postRepository } = makePostsService({
      postRepository: {
        getScheduledPostDates: vi.fn().mockResolvedValue([
          { publishDate: new Date('2026-06-11T10:00:00.000Z') },
          { publishDate: new Date('2026-06-12T10:00:00.000Z') },
          { publishDate: new Date('2026-06-15T10:00:00.000Z') },
        ]),
        countPostsFromDay: vi.fn().mockResolvedValue(14),
      },
    });

    const result = await service.getSchedule('org-1', 7, 'UTC');

    expect(result.days.map((d: any) => d.count)).toEqual([1, 1, 0, 0, 1, 0, 0]);
    expect(result.gaps).toEqual(['2026-06-13', '2026-06-14', '2026-06-16', '2026-06-17']);
  });

  it('suppresses gaps for low-volume orgs', async () => {
    const { service, postRepository } = makePostsService({
      postRepository: {
        getScheduledPostDates: vi.fn().mockResolvedValue([]),
        countPostsFromDay: vi.fn().mockResolvedValue(7),
      },
    });

    const result = await service.getSchedule('org-1', 7, 'UTC');
    expect(result.gaps).toEqual([]);
  });
});

describe('1.2 — retry post', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-06-11T12:00:00.000Z'));
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.mocked(inngest.send).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resets ERROR post to QUEUE and re-emits publish', async () => {
    const { service, postRepository } = makePostsService({
      postRepository: {
        getPostById: vi.fn().mockResolvedValue({
          id: 'p1',
          organizationId: 'org-1',
          state: 'ERROR',
          publishDate: new Date('2026-06-11T10:00:00.000Z'),
          integration: { providerIdentifier: 'x', providerVersion: 'v1' },
        }),
      },
    });
    const startSpy = vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);

    await service.retryPost('org-1', 'p1');

    expect(postRepository.retryPost).toHaveBeenCalledWith(
      'p1',
      'org-1',
      expect.any(Date),
    );
    expect(startSpy).toHaveBeenCalledWith('x', 'p1', 'org-1', State.QUEUE, 'v1');
  });

  it('rejects non-ERROR posts', async () => {
    const { service, postRepository } = makePostsService({
      postRepository: {
        getPostById: vi.fn().mockResolvedValue({
          id: 'p1',
          organizationId: 'org-1',
          state: 'PUBLISHED',
          integration: { providerIdentifier: 'x' },
        }),
      },
    });

    await expect(service.retryPost('org-1', 'p1')).rejects.toThrow('not in an error state');
  });
});


describe('POLL-11 — cap draft scheduling loops', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-06-11T12:00:00.000Z'));
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('findTime terminates with an error when every draft date is in the past', async () => {
    const { service } = makePostsService({
      integrationService: {
        getIntegrationsList: vi.fn().mockResolvedValue([
          {
            id: 'int-1',
            providerIdentifier: 'linkedin',
            disabled: false,
          },
        ]),
      },
    });

    await expect(
      service.generatePostsDraft('org-1', {
        week: 1,
        year: 2000,
        url: 'https://example.com',
        posts: [{ list: [{ post: 'hello' }] }],
      } as any)
    ).rejects.toThrow('Unable to find a future draft time in the selected week');
  });

  it('findFreeDateTimeRecursive terminates with an error after exhausting the search window', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostsCountsByDates.mockResolvedValue([]);

    await expect(
      (service as any).findFreeDateTimeRecursive(
        'org-1',
        [60, 120],
        dayjs.utc().startOf('day'),
        0,
        3
      )
    ).rejects.toThrow(
      'Unable to find a free publishing slot within the configured time window'
    );

    expect(postRepository.getPostsCountsByDates).toHaveBeenCalledTimes(3);
  });

  it('findFreeDateTimeRecursive rejects an empty posting-times list immediately', async () => {
    const { service, postRepository } = makePostsService();

    await expect(
      (service as any).findFreeDateTimeRecursive(
        'org-1',
        [],
        dayjs.utc().startOf('day')
      )
    ).rejects.toThrow('No posting times configured for this organization');

    expect(postRepository.getPostsCountsByDates).not.toHaveBeenCalled();
  });
});

describe('findFreeDateTime selected channels', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-06-01T01:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses the next local daytime slot for an exact legacy schedule', async () => {
    const { service, postRepository, integrationService } = makePostsService();
    integrationService.findFreeDateTime.mockResolvedValue([
      { id: 'int-1', times: [120, 400, 700] },
    ]);
    postRepository.getAvailablePostingDates.mockImplementation(
      async (_orgId: string, candidates: Date[]) => candidates
    );

    const result = await service.findFreeDateTime('org-1', {
      integrationIds: ['int-1'],
      timezone: 'Asia/Manila',
    });

    expect(integrationService.findFreeDateTime).toHaveBeenCalledWith('org-1', [
      'int-1',
    ]);
    expect(result).toBe('2026-06-01T01:20:00');
    expect(dayjs(result + 'Z').tz('Asia/Manila').format('HH:mm')).toBe('09:20');
  });

  it('skips an occupied legacy fallback and returns the next free daytime slot', async () => {
    const { service, postRepository, integrationService } = makePostsService();
    integrationService.findFreeDateTime.mockResolvedValue([
      { id: 'int-1', times: [700, 120, 400] },
    ]);
    postRepository.getAvailablePostingDates.mockImplementation(
      async (_orgId: string, candidates: Date[]) => candidates.slice(1)
    );

    const result = await service.findFreeDateTime('org-1', {
      integrationIds: ['int-1'],
      timezone: 'Asia/Manila',
    });

    expect(result).toBe('2026-06-01T06:10:00');
    expect(postRepository.getAvailablePostingDates).toHaveBeenCalledWith(
      'org-1',
      expect.any(Array),
      ['int-1']
    );
  });

  it('does not replace a customized schedule containing a legacy time', async () => {
    const { service, postRepository, integrationService } = makePostsService();
    integrationService.findFreeDateTime.mockResolvedValue([
      { id: 'int-1', times: [120, 600] },
    ]);
    postRepository.getAvailablePostingDates.mockImplementation(
      async (_orgId: string, candidates: Date[]) =>
        candidates.filter((candidate) => candidate > new Date())
    );

    const result = await service.findFreeDateTime('org-1', {
      integrationIds: ['int-1'],
      timezone: 'Asia/Manila',
    });

    expect(result).toBe('2026-06-01T02:00:00');
    expect(dayjs(result + 'Z').tz('Asia/Manila').format('HH:mm')).toBe('10:00');
  });

  it('keeps legacy UTC behavior when no zone is supplied', async () => {
    const { service, postRepository, integrationService } = makePostsService();
    integrationService.findFreeDateTime.mockResolvedValue([
      { id: 'int-1', times: [120] },
    ]);
    postRepository.getPostsCountsByDates.mockResolvedValue([120]);

    const result = await service.findFreeDateTime('org-1', {
      integrationIds: ['int-1'],
    });

    expect(result).toBe('2026-06-01T02:00:00');
    expect(postRepository.getPostsCountsByDates).toHaveBeenCalledWith(
      'org-1',
      [120],
      expect.anything()
    );
  });

  it('treats another channel’s post as occupying a legacy UTC slot', async () => {
    const { service, postRepository, integrationService } = makePostsService();
    integrationService.findFreeDateTime.mockResolvedValue([
      { id: 'int-1', times: [120, 400] },
    ]);
    postRepository.getPostsCountsByDates.mockImplementation(
      (_orgId: string, times: number[]) => times.slice(1)
    );

    const result = await service.findFreeDateTime('org-1', {
      integrationIds: ['int-1'],
    });

    expect(result).toBe('2026-06-01T06:40:00');
    expect(postRepository.getPostsCountsByDates).toHaveBeenCalledWith(
      'org-1',
      [120, 400],
      expect.anything()
    );
  });

  it('rejects an invalid IANA time zone', async () => {
    const { service, integrationService } = makePostsService();
    integrationService.findFreeDateTime.mockResolvedValue([
      { id: 'int-1', times: [120, 400, 700] },
    ]);

    await expect(
      service.findFreeDateTime('org-1', { timezone: 'Not/AZone' })
    ).rejects.toThrow('Invalid time zone');
  });
});

describe('getPostsByGroup', () => {
  it('returns 404 for an unknown, deleted, or inaccessible group', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostsByGroup.mockResolvedValue([]);

    await expect(service.getPostsByGroup('org-1', 'missing')).rejects.toMatchObject({
      status: 404,
      message: 'Post not found',
    });
  });

  it('preserves the group response and strips integration secrets', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostsByGroup.mockResolvedValue([
      {
        id: 'post-1',
        group: 'group-1',
        integrationId: 'channel-1',
        settings: '{}',
        image: '[]',
        integration: {
          id: 'channel-1',
          providerIdentifier: 'x',
          name: 'Test channel',
          picture: 'picture.png',
          profile: 'profile',
          token: 'SECRET_TOKEN',
          refreshToken: 'SECRET_REFRESH',
        },
      },
    ]);

    const result = await service.getPostsByGroup('org-1', 'group-1');

    expect(result.group).toBe('group-1');
    expect(result.integration).toBe('channel-1');
    expect(result.posts).toHaveLength(1);
    expect(result.posts[0].integration).toEqual({
      id: 'channel-1',
      providerIdentifier: 'x',
      providerName: 'X',
      name: 'Test channel',
      picture: 'picture.png',
      profile: 'profile',
    });
  });
});

describe('getCampaignDrafts', () => {
  it('rebuilds nested draft threads and exposes only each thread root', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getCampaignDrafts.mockResolvedValue([
      {
        id: 'root-1',
        parentPostId: null,
        group: 'group-1',
        content: 'Root',
        image: '[]',
        delay: 0,
      },
      {
        id: 'child-1',
        parentPostId: 'root-1',
        group: 'group-1',
        content: 'Second',
        image: '[]',
        delay: 5,
      },
      {
        id: 'child-2',
        parentPostId: 'child-1',
        group: 'group-1',
        content: 'Third',
        image: '[]',
        delay: 10,
      },
      {
        id: 'root-2',
        parentPostId: null,
        group: 'group-2',
        content: 'Other draft',
        image: '[]',
        delay: 0,
      },
    ]);

    const result = await service.getCampaignDrafts('org-1', 'campaign-1');

    expect(Object.keys(result)).toEqual(['group-1', 'group-2']);
    expect(result['group-1']).toHaveLength(1);
    expect(result['group-1'][0].id).toBe('root-1');
    expect(result['group-1'][0].childrenPost.map((post: any) => post.id)).toEqual([
      'child-1',
    ]);
    expect(result['group-1'][0].childrenPost[0].childrenPost.map((post: any) => post.id)).toEqual([
      'child-2',
    ]);
    expect(result['group-2'].map((post: any) => post.id)).toEqual(['root-2']);
  });
});

describe('getPostGroupDebugExport', () => {
  it('returns 404 for an empty group before reading its publish date', async () => {
    const { service, postRepository } = makePostsService();
    postRepository.getPostsByGroup.mockResolvedValue([]);

    await expect(service.getPostGroupDebugExport('org-1', 'missing')).rejects.toMatchObject({
      status: 404,
      message: 'Post not found',
    });
    expect(postRepository.getErrorsByPostIds).not.toHaveBeenCalled();
  });
});

describe('imported post mutation guards', () => {
  it('rejects deletion of an imported group', async () => {
    const { service, postRepository } = makePostsService({
      postRepository: {
        getPostsByGroup: vi.fn().mockResolvedValue([{ creationMethod: 'IMPORT' }]),
        deletePost: vi.fn(),
      },
    });

    await expect(service.deletePost('org-1', 'group-1')).rejects.toThrow(
      'Imported posts are read-only',
    );
    expect(postRepository.deletePost).not.toHaveBeenCalled();
  });

  it('rejects date and release-id changes for an imported post', async () => {
    const { service, postRepository } = makePostsService({
      postRepository: {
        getPostById: vi.fn().mockResolvedValue({
          id: 'post-1',
          creationMethod: 'IMPORT',
          state: 'PUBLISHED',
        }),
        updateReleaseId: vi.fn(),
      },
    });

    await expect(service.changeDate('org-1', 'post-1', '2030-01-01')).rejects.toThrow(
      'Imported posts are read-only',
    );
    await expect(service.updateReleaseId('org-1', 'post-1', 'release-2')).rejects.toThrow(
      'Imported posts are read-only',
    );
    expect(postRepository.changeDate).not.toHaveBeenCalled();
    expect(postRepository.updateReleaseId).not.toHaveBeenCalled();
  });

  it.each(['schedule', 'draft'] as const)(
    'rejects a public API status change to %s for an imported post',
    async (status) => {
      const { service, postRepository } = makePostsService({
        postRepository: {
          getPostById: vi.fn().mockResolvedValue({
            id: 'post-1',
            creationMethod: 'IMPORT',
            state: 'PUBLISHED',
            publishDate: '2026-12-01T00:00:00.000Z',
            integration: { providerIdentifier: 'x' },
          }),
          changeState: vi.fn(),
        },
      });
      const startSpy = vi.spyOn(service, 'startWorkflow');

      await expect(
        service.changePostStatus('org-1', 'post-1', status)
      ).rejects.toThrow('Imported posts are read-only');
      expect(postRepository.changeState).not.toHaveBeenCalled();
      expect(startSpy).not.toHaveBeenCalled();
    }
  );

  it('rejects a group date edit for an imported group, including the update action', async () => {
    const { service, postRepository } = makePostsService({
      postRepository: {
        getPostsByGroup: vi.fn().mockResolvedValue([{ creationMethod: 'IMPORT' }]),
        getPostRootsByGroup: vi.fn().mockResolvedValue([
          { id: 'post-1', state: 'PUBLISHED', integration: null },
        ]),
        changeGroupDate: vi.fn(),
      },
    });

    await expect(
      service.changeGroupDate('org-1', 'group-1', '2030-01-01', 'update')
    ).rejects.toThrow('Imported posts are read-only');
    expect(postRepository.getPostRootsByGroup).not.toHaveBeenCalled();
    expect(postRepository.changeGroupDate).not.toHaveBeenCalled();
  });

  it('rejects a composer update targeting an imported group', async () => {
    const { service } = makePostsService({
      postRepository: {
        getPostsByGroup: vi.fn().mockResolvedValue([{ creationMethod: 'IMPORT' }]),
      },
      integrationService: {
        getIntegrationById: vi.fn().mockResolvedValue({
          id: 'channel-1',
          providerIdentifier: 'x',
        }),
      },
    });

    await expect(service.validateAndCreatePost('org-1', {
      type: 'update',
      date: '2030-01-01T00:00:00.000Z',
      shortLink: false,
      tags: [],
      posts: [{
        group: 'group-1',
        integration: { id: 'channel-1' },
        settings: { __type: 'x' },
        value: [{ content: 'changed', image: [] }],
      }],
    } as any, 'WEB' as any)).rejects.toThrow('Imported posts are read-only');
  });

  it.each([
    { type: 'schedule', label: 'scheduling' },
    { type: 'now', label: 'posting now' },
    { type: 'draft', label: 'saving as draft' },
  ] as const)('rejects $label an imported post', async ({ type }) => {
    const { service } = makePostsService({
      postRepository: {
        getPostById: vi.fn().mockResolvedValue({
          id: 'post-1',
          creationMethod: 'IMPORT',
        }),
      },
      integrationService: {
        getIntegrationById: vi.fn().mockResolvedValue({
          id: 'channel-1',
          providerIdentifier: 'x',
        }),
      },
    });

    await expect(service.validateAndCreatePost('org-1', {
      type,
      date: '2030-01-01T00:00:00.000Z',
      shortLink: false,
      tags: [],
      posts: [{
        integration: { id: 'channel-1' },
        settings: { __type: 'x' },
        value: [{ id: 'post-1', content: 'changed', image: [] }],
      }],
    } as any, 'WEB' as any)).rejects.toThrow('Imported posts are read-only');
  });

  it('allows the narrow tag-only update for an imported post', async () => {
    const { service, postRepository } = makePostsService({
      postRepository: {
        getPostById: vi.fn().mockResolvedValue({ id: 'post-1', creationMethod: 'IMPORT' }),
        updatePostTags: vi.fn().mockResolvedValue({ id: 'post-1' }),
      },
    });
    const tags = [{ value: 'launch', label: 'launch' }];

    await expect(service.updatePostTags('org-1', 'post-1', tags)).resolves.toEqual({
      id: 'post-1',
    });
    expect(postRepository.updatePostTags).toHaveBeenCalledWith('org-1', 'post-1', tags);
  });
});

describe('PostsService.deletePostsForChannel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.mocked(inngest.send).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    vi.mocked(inngest.send).mockResolvedValue(undefined);
  });

  it('deletes ordinary groups and deliberately preserves imported snapshots', async () => {
    const { service, integrationService, postRepository } = makePostsService({
      integrationService: {
        getPostsForChannel: vi
          .fn()
          .mockResolvedValue([
            { group: 'ordinary-1' },
            { group: 'imported-1' },
            { group: 'ordinary-2' },
          ]),
      },
      postRepository: {
        getGroupCreationMethods: vi.fn().mockResolvedValue([
          { group: 'ordinary-1', creationMethod: CreationMethod.WEB },
          { group: 'imported-1', creationMethod: CreationMethod.IMPORT },
          { group: 'ordinary-2', creationMethod: CreationMethod.WEB },
        ]),
        deletePostsForGroups: vi.fn().mockResolvedValue({
          count: 2,
          posts: [{ id: 'parent-1' }, { id: 'parent-2' }],
        }),
      },
    });
    const deletePostSpy = vi.spyOn(service, 'deletePost');

    await expect(
      service.deletePostsForChannel('org-1', 'channel-1')
    ).resolves.toBeUndefined();

    expect(integrationService.getPostsForChannel).toHaveBeenCalledWith(
      'org-1',
      'channel-1'
    );
    expect(postRepository.getGroupCreationMethods).toHaveBeenCalledWith(
      'org-1',
      ['ordinary-1', 'imported-1', 'ordinary-2']
    );
    expect(postRepository.getPostsByGroup).not.toHaveBeenCalled();
    expect(deletePostSpy).not.toHaveBeenCalled();
    expect(postRepository.deletePostsForGroups).toHaveBeenCalledWith(
      'org-1',
      ['ordinary-1', 'ordinary-2']
    );
    expect(inngest.send).toHaveBeenCalledTimes(1);
    expect(inngest.send).toHaveBeenCalledWith([
      { name: 'post/cancel', data: { postId: 'parent-1' } },
      { name: 'post/cancel', data: { postId: 'parent-2' } },
    ]);
  });

  it('soft-deletes 1,000 posts with bounded queries and one batched cancel send', async () => {
    const groups = Array.from({ length: 1_000 }, (_, index) => ({
      group: `group-${index}`,
    }));
    const parents = groups.map((_, index) => ({ id: `post-${index}` }));
    const { service, integrationService, postRepository } = makePostsService({
      integrationService: {
        getPostsForChannel: vi.fn().mockResolvedValue(groups),
      },
      postRepository: {
        getGroupCreationMethods: vi.fn().mockResolvedValue(
          groups.map(({ group }) => ({
            group,
            creationMethod: CreationMethod.WEB,
          }))
        ),
        deletePostsForGroups: vi.fn().mockResolvedValue({
          count: 1_000,
          posts: parents,
        }),
      },
    });

    await expect(
      service.deletePostsForChannel('org-1', 'channel-1')
    ).resolves.toBeUndefined();

    expect(integrationService.getPostsForChannel).toHaveBeenCalledTimes(1);
    expect(postRepository.getGroupCreationMethods).toHaveBeenCalledTimes(1);
    expect(postRepository.getPostsByGroup).not.toHaveBeenCalled();
    expect(postRepository.deletePost).not.toHaveBeenCalled();
    expect(postRepository.deletePostsForGroups).toHaveBeenCalledTimes(1);
    expect(postRepository.deletePostsForGroups).toHaveBeenCalledWith(
      'org-1',
      groups.map(({ group }) => group)
    );
    expect(inngest.send).toHaveBeenCalledTimes(1);
    expect(inngest.send).toHaveBeenCalledWith(
      parents.map(({ id }) => ({
        name: 'post/cancel',
        data: { postId: id },
      }))
    );
  });

  it('returns without querying posts when the channel has no groups', async () => {
    const { service, integrationService, postRepository } = makePostsService({
      integrationService: {
        getPostsForChannel: vi.fn().mockResolvedValue([]),
      },
    });

    await expect(
      service.deletePostsForChannel('org-1', 'channel-1')
    ).resolves.toBeUndefined();

    expect(integrationService.getPostsForChannel).toHaveBeenCalledWith(
      'org-1',
      'channel-1'
    );
    expect(postRepository.getGroupCreationMethods).not.toHaveBeenCalled();
    expect(postRepository.deletePostsForGroups).not.toHaveBeenCalled();
    expect(inngest.send).not.toHaveBeenCalled();
  });

  it('does nothing when every group is an imported snapshot', async () => {
    const { service, postRepository } = makePostsService({
      integrationService: {
        getPostsForChannel: vi.fn().mockResolvedValue([{ group: 'imported-1' }]),
      },
      postRepository: {
        getGroupCreationMethods: vi.fn().mockResolvedValue([
          { group: 'imported-1', creationMethod: CreationMethod.IMPORT },
        ]),
      },
    });

    await expect(
      service.deletePostsForChannel('org-1', 'channel-1')
    ).resolves.toBeUndefined();

    expect(postRepository.deletePostsForGroups).not.toHaveBeenCalled();
    expect(inngest.send).not.toHaveBeenCalled();
  });

  it('surfaces cleanup failures so the channel delete is blocked', async () => {
    const { service, postRepository } = makePostsService({
      integrationService: {
        getPostsForChannel: vi
          .fn()
          .mockResolvedValue([{ group: 'fails' }, { group: 'other' }]),
      },
      postRepository: {
        getGroupCreationMethods: vi.fn().mockResolvedValue([
          { group: 'fails', creationMethod: CreationMethod.WEB },
          { group: 'other', creationMethod: CreationMethod.WEB },
        ]),
        deletePostsForGroups: vi
          .fn()
          .mockRejectedValue(new Error('database unavailable')),
      },
    });
    const errorSpy = vi.spyOn(Logger, 'error').mockImplementation(() => {});

    await expect(
      service.deletePostsForChannel('org-1', 'channel-1')
    ).rejects.toMatchObject({ status: 500 });

    expect(postRepository.deletePostsForGroups).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(inngest.send).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('treats a zero-row soft-delete as a cleanup failure', async () => {
    const { service, postRepository } = makePostsService({
      integrationService: {
        getPostsForChannel: vi.fn().mockResolvedValue([{ group: 'misses' }]),
      },
      postRepository: {
        getGroupCreationMethods: vi.fn().mockResolvedValue([
          { group: 'misses', creationMethod: CreationMethod.WEB },
        ]),
        deletePostsForGroups: vi
          .fn()
          .mockResolvedValue({ count: 0, posts: [] }),
      },
    });
    const errorSpy = vi.spyOn(Logger, 'error').mockImplementation(() => {});

    await expect(
      service.deletePostsForChannel('org-1', 'channel-1')
    ).rejects.toMatchObject({ status: 500 });

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(inngest.send).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('logs a warning but completes when the batched cancel send fails', async () => {
    const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    vi.mocked(inngest.send).mockRejectedValue(new Error('Inngest down'));
    const { service } = makePostsService({
      integrationService: {
        getPostsForChannel: vi.fn().mockResolvedValue([{ group: 'ordinary-1' }]),
      },
      postRepository: {
        getGroupCreationMethods: vi.fn().mockResolvedValue([
          { group: 'ordinary-1', creationMethod: CreationMethod.WEB },
        ]),
        deletePostsForGroups: vi.fn().mockResolvedValue({
          count: 1,
          posts: [{ id: 'parent-1' }],
        }),
      },
    });

    await expect(
      service.deletePostsForChannel('org-1', 'channel-1')
    ).resolves.toBeUndefined();

    expect(inngest.send).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to send post/cancel events for 1 post')
    );
    warnSpy.mockRestore();
  });

  it('skips the batched cancel send when Inngest is disabled', async () => {
    vi.mocked(isInngestEnabled).mockReturnValue(false);
    const { service } = makePostsService({
      integrationService: {
        getPostsForChannel: vi.fn().mockResolvedValue([{ group: 'ordinary-1' }]),
      },
      postRepository: {
        getGroupCreationMethods: vi.fn().mockResolvedValue([
          { group: 'ordinary-1', creationMethod: CreationMethod.WEB },
        ]),
        deletePostsForGroups: vi.fn().mockResolvedValue({
          count: 1,
          posts: [{ id: 'parent-1' }],
        }),
      },
    });

    await expect(
      service.deletePostsForChannel('org-1', 'channel-1')
    ).resolves.toBeUndefined();

    expect(inngest.send).not.toHaveBeenCalled();
  });
});

describe('PostsService.preflightCheck structured findings', () => {
  const baseResult = (overrides: Record<string, any> = {}) => ({
    id: 'int-1',
    identifier: 'instagram',
    name: 'Connected account',
    valid: true,
    settingsError: '',
    settingsField: undefined,
    errors: true,
    emptyContent: false,
    tooLong: false,
    characterCount: 0,
    maximumCharacters: 2200,
    ...overrides,
  });

  const runPreflight = async (
    results: Record<string, any>[],
    posts: Record<string, any>[],
    provider: Record<string, any> | null = {
      name: 'Instagram\n(Facebook Business)',
    }
  ) => {
    const integrationService = {
      getIntegrationsByIds: vi.fn().mockResolvedValue(
        results.map((result) => ({
          id: result.id,
          providerIdentifier: result.identifier,
          providerVersion: 'v1',
        }))
      ),
    };
    const { service } = makePostsService({ integrationService });
    vi.spyOn(service, 'validatePosts').mockResolvedValue(results as any);
    (service as any)._integrationManager.getSocialIntegrationUnchecked.mockReturnValue(
      provider
    );
    (service as any)._integrationManager.getSocialProviderName.mockImplementation(
      (identifier: string, options?: any) =>
        options?.provider?.name?.split(/\r?\n/)[0].trim() ||
        options?.fallback ||
        'Unavailable platform'
    );

    return service.preflightCheck('org-1', { posts } as any);
  };

  it('returns an actionable Instagram media finding and preserves legacy text', async () => {
    const response = await runPreflight(
      [
        baseResult({
          errors: 'Should have at least one media',
        }),
      ],
      [
        {
          integration: { id: 'int-1' },
          settings: {},
          value: [{ content: 'Caption', image: [] }],
        },
      ]
    );

    expect(response.results[0].findings).toEqual([
      {
        code: 'media_required',
        severity: 'block',
        integrationId: 'int-1',
        providerIdentifier: 'instagram',
        field: 'media',
        params: { platform: 'Instagram' },
      },
    ]);
    expect(response.results[0].blocks).toEqual([
      'Should have at least one media',
    ]);
    expect(response.results[0].name).toBe('Connected account');
    expect(response.results[0].providerName).toBe('Instagram');
    expect(response.results[0].platform).toBe('Instagram');
    expect(response.blocking).toHaveLength(1);
  });

  it.each([
    {
      identifier: 'instagram',
      providerName: 'Instagram\n(Facebook Business)',
      accountName: 'Business account',
    },
    {
      identifier: 'instagram-standalone',
      providerName: 'Instagram\n(Standalone)',
      accountName: 'Standalone account',
    },
  ])(
    'returns the shared providerName for $identifier without using the account name',
    async ({ identifier, providerName, accountName }) => {
      const response = await runPreflight(
        [baseResult({ identifier, name: accountName })],
        [
          {
            integration: { id: 'int-1' },
            settings: {},
            value: [{ content: 'Caption', image: [] }],
          },
        ],
        { name: providerName }
      );

      expect(response.results[0]).toEqual(
        expect.objectContaining({
          identifier,
          name: accountName,
          providerName: 'Instagram',
          platform: 'Instagram',
        })
      );
    }
  );

  it('falls back to the provider identifier when the adapter is unavailable', async () => {
    const response = await runPreflight(
      [baseResult({ identifier: 'instagram-standalone' })],
      [
        {
          integration: { id: 'int-1' },
          settings: {},
          value: [{ content: 'Caption', image: [] }],
        },
      ],
      null
    );

    expect(response.results[0].providerName).toBe('instagram-standalone');
    expect(response.results[0].platform).toBe('instagram-standalone');
    expect(response.results[0].name).toBe('Connected account');
  });

  it('does not report a non-media provider error as missing media', async () => {
    const response = await runPreflight(
      [
        baseResult({
          identifier: 'gmb',
          errors: 'Event posts require an event title',
        }),
      ],
      [
        {
          integration: { id: 'int-1' },
          settings: { topicType: 'EVENT' },
          value: [{ content: 'Caption', image: [] }],
        },
      ],
      { name: 'Google Business' }
    );

    expect(response.results[0].findings).toEqual([
      {
        code: 'provider_error',
        severity: 'block',
        integrationId: 'int-1',
        providerIdentifier: 'gmb',
        params: {
          platform: 'Google Business',
          message: 'Event posts require an event title',
        },
      },
    ]);
    expect(response.results[0].findings[0].code).not.toBe('media_required');
    expect(response.results[0].blocks).toEqual([
      'Event posts require an event title',
    ]);
  });

  it('retains the provider reason for an incompatible attached media item', async () => {
    const response = await runPreflight(
      [
        baseResult({
          identifier: 'pinterest',
          errors:
            'If posting a video you have to also include a cover image as second media',
        }),
      ],
      [
        {
          integration: { id: 'int-1' },
          settings: {},
          value: [
            { content: 'Caption', image: [{ path: 'video.mp4' }] },
          ],
        },
      ],
      { name: 'Pinterest' }
    );

    expect(response.results[0].findings[0]).toEqual({
      code: 'media_invalid',
      severity: 'block',
      integrationId: 'int-1',
      providerIdentifier: 'pinterest',
      field: 'media',
      params: {
        platform: 'Pinterest',
        message:
          'If posting a video you have to also include a cover image as second media',
      },
    });
  });

  it('includes the failing settings field and current character count', async () => {
    const response = await runPreflight(
      [
        baseResult({
          identifier: 'dribbble',
          valid: false,
          settingsError: 'Title is required',
          settingsField: 'title',
          tooLong: true,
          characterCount: 2301,
        }),
      ],
      [
        {
          integration: { id: 'int-1' },
          settings: {},
          value: [{ content: 'Caption', image: [] }],
        },
      ],
      { name: 'Dribbble' }
    );

    expect(response.results[0].findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'too_long',
          severity: 'block',
          field: 'content',
          params: {
            platform: 'Dribbble',
            characterCount: 2301,
            maximumCharacters: 2200,
          },
        }),
        expect.objectContaining({
          code: 'invalid_settings',
          severity: 'block',
          field: 'title',
          params: { platform: 'Dribbble', message: 'Title is required' },
        }),
      ])
    );
    expect(response.results[0].characterCount).toBe(2301);
  });

  it('de-duplicates warnings repeated across thread items and media', async () => {
    const response = await runPreflight(
      [baseResult({ characterCount: 20 })],
      [
        {
          integration: { id: 'int-1' },
          settings: {},
          value: [
            {
              content: 'https://example.com/one',
              image: [{ path: 'one.png' }, { path: 'two.png' }],
            },
            {
              content: 'https://example.com/two',
              image: [{ path: 'three.png' }],
            },
          ],
        },
      ],
      { name: 'Instagram', maxMedia: 1 }
    );

    expect(response.results[0].findings.map((finding: any) => finding.code)).toEqual([
      'missing_alt_text',
      'too_many_media',
      'links_present',
    ]);
    expect(response.results[0].warnings).toEqual([
      'Some media items are missing alt text',
      'Platform supports max 1 media items',
      'Post contains links — ensure they are safe and functional',
    ]);
    expect(response.passed).toBe(false);
    expect(response.blocking).toHaveLength(0);
  });
});

describe('PostsService.getMissingContent — refresh retry bound', () => {
  it('refreshes once and returns empty when the provider keeps throwing RefreshTokenError', async () => {
    const post = {
      id: 'post-1',
      releaseId: 'missing',
      integrationId: 'int-1',
      integration: {
        id: 'int-1',
        organizationId: 'org-1',
        providerIdentifier: 'instagram',
        providerVersion: 'v1',
        providerConfigId: 'cfg-1',
        internalId: 'ig-1',
        token: 'token',
        tokenExpiration: null,
      },
    };
    const missing = vi
      .fn()
      .mockRejectedValue(new RefreshTokenError('instagram', '{}', ''));
    const integrationManager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue({
        missing,
        refreshWait: false,
      }),
    };
    const refresh = vi
      .fn()
      .mockResolvedValueOnce({ accessToken: 'fresh' })
      .mockRejectedValue(new Error('refresh loop'));
    const service = new PostsService(
      { getPostById: vi.fn().mockResolvedValue(post) } as any,
      {} as any,
      integrationManager as any,
      { disconnectChannel: vi.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      { refresh } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      service.getMissingContent('org-1', 'post-1')
    ).resolves.toEqual([]);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(missing).toHaveBeenCalledTimes(2);
  });
});

describe('PostsService.checkPostAnalytics VPN egress', () => {
  it('runs the token refresh and post analytics fetch on the channel dispatcher', async () => {
    const vpnDispatcher = { id: 'vpn-dispatcher-1' };
    let refreshSeenDispatcher: unknown;
    let analyticsSeenDispatcher: unknown;

    const post = {
      id: 'post-1',
      releaseId: 'release-1',
      integrationId: 'int-1',
      integration: {
        id: 'int-1',
        organizationId: 'org-1',
        providerIdentifier: 'instagram',
        providerVersion: 'v1',
        providerConfigId: 'cfg-1',
        internalId: 'ig-1',
        token: 'token',
        tokenExpiration: null,
      },
    };

    const integrationManager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue({
        postAnalytics: vi.fn(async () => {
          analyticsSeenDispatcher = getVpnDispatcher();
          return [];
        }),
        refreshWait: false,
      }),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      mergeExternalInstanceDetails: vi.fn((_integration: any, details: any) => details),
    };
    const refresh = vi.fn(async () => {
      refreshSeenDispatcher = getVpnDispatcher();
      return { accessToken: 'fresh-token' };
    });
    const egress = new ChannelEgressService(
      {
        getVpnSelectionForIntegration: vi.fn().mockResolvedValue({
          identifier: 'custom-proxy',
          regionId: 'region-1',
          vpnVersion: 'v1',
        }),
      } as any,
      {
        resolveProxyForChannel: vi
          .fn()
          .mockResolvedValue({ region: { id: 'region-1' } }),
      } as any,
      { get: vi.fn().mockReturnValue(vpnDispatcher) } as any
    );
    const service = new PostsService(
      { getPostById: vi.fn().mockResolvedValue(post) } as any,
      {} as any,
      integrationManager as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { refresh } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any, // _notificationService
      egress
    );

    await service.checkPostAnalytics('org-1', 'post-1', 30, true);

    expect(refreshSeenDispatcher).toBe(vpnDispatcher);
    expect(analyticsSeenDispatcher).toBe(vpnDispatcher);
    expect(getVpnDispatcher()).toBeUndefined();
  });
});

describe('PostsService.getMissingContent VPN egress', () => {
  it('runs the token refresh and missing-content fetch on the channel dispatcher', async () => {
    const vpnDispatcher = { id: 'vpn-dispatcher-1' };
    let refreshSeenDispatcher: unknown;
    let missingSeenDispatcher: unknown;

    const post = {
      id: 'post-1',
      releaseId: 'missing',
      integrationId: 'int-1',
      integration: {
        id: 'int-1',
        organizationId: 'org-1',
        providerIdentifier: 'instagram',
        providerVersion: 'v1',
        providerConfigId: 'cfg-1',
        internalId: 'ig-1',
        token: 'token',
        tokenExpiration: null,
      },
    };

    const integrationManager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue({
        missing: vi.fn(async () => {
          missingSeenDispatcher = getVpnDispatcher();
          return [];
        }),
        refreshWait: false,
      }),
    };
    const refresh = vi.fn(async () => {
      refreshSeenDispatcher = getVpnDispatcher();
      return { accessToken: 'fresh-token' };
    });
    const egress = new ChannelEgressService(
      {
        getVpnSelectionForIntegration: vi.fn().mockResolvedValue({
          identifier: 'custom-proxy',
          regionId: 'region-1',
          vpnVersion: 'v1',
        }),
      } as any,
      {
        resolveProxyForChannel: vi
          .fn()
          .mockResolvedValue({ region: { id: 'region-1' } }),
      } as any,
      { get: vi.fn().mockReturnValue(vpnDispatcher) } as any
    );
    const service = new PostsService(
      { getPostById: vi.fn().mockResolvedValue(post) } as any,
      {} as any,
      integrationManager as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { refresh } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any, // _notificationService
      egress
    );

    await service.getMissingContent('org-1', 'post-1', true);

    expect(refreshSeenDispatcher).toBe(vpnDispatcher);
    expect(missingSeenDispatcher).toBe(vpnDispatcher);
    expect(getVpnDispatcher()).toBeUndefined();
  });
});

describe('PostsService.checkPostAnalytics — refresh retry bound', () => {
  it('refreshes once and returns empty when post analytics keeps throwing RefreshTokenError', async () => {
    vi.mocked(ioRedis.get).mockReset().mockResolvedValue(null as any);
    vi.mocked(ioRedis.set).mockReset().mockResolvedValue('OK' as any);

    const post = {
      id: 'post-1',
      releaseId: 'release-1',
      integrationId: 'int-1',
      integration: {
        id: 'int-1',
        organizationId: 'org-1',
        providerIdentifier: 'instagram',
        providerVersion: 'v1',
        providerConfigId: 'cfg-1',
        internalId: 'ig-1',
        token: 'token',
        tokenExpiration: null,
      },
    };
    const postAnalytics = vi
      .fn()
      .mockRejectedValue(new RefreshTokenError('instagram', '{}', ''));
    const integrationManager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue({
        postAnalytics,
        refreshWait: false,
      }),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      mergeExternalInstanceDetails: vi.fn((_integration: any, details: any) => details),
    };
    const refresh = vi.fn().mockResolvedValue({ accessToken: 'fresh' });
    const service = new PostsService(
      { getPostById: vi.fn().mockResolvedValue(post) } as any,
      {} as any,
      integrationManager as any,
      { disconnectChannel: vi.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      { refresh } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      service.checkPostAnalytics('org-1', 'post-1', 30)
    ).resolves.toEqual([]);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(postAnalytics).toHaveBeenCalledTimes(2);
    // No analytics cache entry is written; the KAN-2784 failure marker is.
    expect(ioRedis.set).not.toHaveBeenCalledWith(
      'integration:org-1:post-1:30',
      expect.anything(),
      'EX',
      expect.anything()
    );
    expect(ioRedis.set).toHaveBeenCalledWith(
      'integration-failed:org-1:post-1:30',
      '1',
      'EX',
      expect.any(Number)
    );
  });
});

describe('PostsService.checkPostAnalytics — thread children', () => {
  const buildService = (post: Record<string, any>) => {
    const postRepository = {
      getPostById: vi.fn().mockResolvedValue(post),
    };
    const integrationManager = {
      getSocialIntegrationUnchecked: vi.fn(),
    };
    const service = new PostsService(
      postRepository as any,
      {} as any,
      integrationManager as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { service, integrationManager };
  };

  it('skips the provider call for a Facebook comment child', async () => {
    const { service, integrationManager } = buildService({
      id: 'child',
      releaseId: 'comment-id',
      parentPostId: 'root',
      integration: { providerIdentifier: 'facebook' },
    });

    await expect(
      service.checkPostAnalytics('org-1', 'child', 30)
    ).resolves.toEqual([]);
    expect(
      integrationManager.getSocialIntegrationUnchecked
    ).not.toHaveBeenCalled();
  });

  it('still polls analytics for a Facebook root post', async () => {
    const { service, integrationManager } = buildService({
      id: 'root',
      releaseId: 'post-id',
      parentPostId: null,
      integration: { providerIdentifier: 'facebook' },
    });

    await service.checkPostAnalytics('org-1', 'root', 30);
    expect(
      integrationManager.getSocialIntegrationUnchecked
    ).toHaveBeenCalledWith('facebook', undefined);
  });
});

describe('PostsService.deletePostForDataDeletion', () => {
  it('hard-deletes imported snapshots and soft-deletes the remaining posts', async () => {
    const { service, postRepository } = makePostsService({
      postRepository: {
        getPostsByGroupIncludingDeleted: vi.fn().mockResolvedValue([
          { id: 'imported-1', group: 'group-1', creationMethod: 'IMPORT' },
          { id: 'web-1', group: 'group-1', creationMethod: 'WEB' },
        ]),
        deleteImportedPostsByGroup: vi.fn().mockResolvedValue({ count: 1, ids: ['imported-1'] }),
        deletePost: vi.fn().mockResolvedValue({ count: 1, posts: [{ id: 'web-1' }] }),
      },
    });

    await expect(service.deletePostForDataDeletion('org-1', 'group-1')).resolves.toEqual({
      error: false,
    });
    expect(postRepository.deleteImportedPostsByGroup).toHaveBeenCalledWith('org-1', 'group-1');
    expect(postRepository.deletePost).toHaveBeenCalledWith('org-1', 'group-1');
    expect(inngest.send).toHaveBeenCalledWith({
      name: 'post/cancel',
      data: { postId: 'web-1' },
    });
  });

  it('does not report an error for a group made only of imported snapshots', async () => {
    const { service, postRepository } = makePostsService({
      postRepository: {
        getPostsByGroupIncludingDeleted: vi.fn().mockResolvedValue([
          { id: 'imported-1', group: 'group-1', creationMethod: 'IMPORT' },
        ]),
        deleteImportedPostsByGroup: vi.fn().mockResolvedValue({ count: 1, ids: ['imported-1'] }),
        deletePost: vi.fn().mockResolvedValue({ count: 0, posts: [] }),
      },
    });

    await expect(service.deletePostForDataDeletion('org-1', 'group-1')).resolves.toEqual({
      error: false,
    });
    expect(postRepository.deleteImportedPostsByGroup).toHaveBeenCalledTimes(1);
  });

  it('throws when the imported hard-delete is partial so the callback can report failed', async () => {
    const { service, postRepository } = makePostsService({
      postRepository: {
        getPostsByGroupIncludingDeleted: vi.fn().mockResolvedValue([
          { id: 'imported-1', group: 'group-1', creationMethod: 'IMPORT' },
          { id: 'imported-2', group: 'group-1', creationMethod: 'IMPORT' },
        ]),
        deleteImportedPostsByGroup: vi.fn().mockResolvedValue({ count: 1, ids: ['imported-1'] }),
      },
    });

    await expect(service.deletePostForDataDeletion('org-1', 'group-1')).rejects.toThrow(
      'Deleted 1 of 2 imported posts',
    );
    expect(postRepository.deletePost).not.toHaveBeenCalled();
  });

  it('bypasses the imported read-only guard that still protects normal deletion', async () => {
    const { service, postRepository } = makePostsService({
      postRepository: {
        getPostsByGroupIncludingDeleted: vi.fn().mockResolvedValue([
          { id: 'imported-1', group: 'group-1', creationMethod: 'IMPORT' },
        ]),
        getPostsByGroup: vi.fn().mockResolvedValue([
          { id: 'imported-1', group: 'group-1', creationMethod: 'IMPORT' },
        ]),
        deleteImportedPostsByGroup: vi.fn().mockResolvedValue({ count: 1, ids: ['imported-1'] }),
        deletePost: vi.fn().mockResolvedValue({ count: 0, posts: [] }),
      },
    });

    await expect(service.deletePost('org-1', 'group-1')).rejects.toThrow(
      'Imported posts are read-only',
    );
    await expect(service.deletePostForDataDeletion('org-1', 'group-1')).resolves.toEqual({
      error: false,
    });
  });
});

describe('PostsService.preflightCheck structured findings', () => {
  const baseResult = (overrides: Record<string, any> = {}) => ({
    id: 'int-1',
    identifier: 'instagram',
    name: 'Connected account',
    valid: true,
    settingsError: '',
    settingsField: undefined,
    errors: true,
    emptyContent: false,
    tooLong: false,
    characterCount: 0,
    maximumCharacters: 2200,
    ...overrides,
  });

  const runPreflight = async (
    results: Record<string, any>[],
    posts: Record<string, any>[],
    provider: Record<string, any> | null = {
      name: 'Instagram\n(Facebook Business)',
    }
  ) => {
    const integrationService = {
      getIntegrationsByIds: vi.fn().mockResolvedValue(
        results.map((result) => ({
          id: result.id,
          providerIdentifier: result.identifier,
          providerVersion: 'v1',
        }))
      ),
    };
    const { service } = makePostsService({ integrationService });
    vi.spyOn(service, 'validatePosts').mockResolvedValue(results as any);
    (service as any)._integrationManager.getSocialIntegrationUnchecked.mockReturnValue(
      provider
    );
    (service as any)._integrationManager.getSocialProviderName.mockImplementation(
      (identifier: string, options?: any) =>
        options?.provider?.name?.split(/\r?\n/)[0].trim() ||
        options?.fallback ||
        'Unavailable platform'
    );

    return service.preflightCheck('org-1', { posts } as any);
  };

  it('returns an actionable Instagram media finding and preserves legacy text', async () => {
    const response = await runPreflight(
      [
        baseResult({
          errors: 'Should have at least one media',
        }),
      ],
      [
        {
          integration: { id: 'int-1' },
          settings: {},
          value: [{ content: 'Caption', image: [] }],
        },
      ]
    );

    expect(response.results[0].findings).toEqual([
      {
        code: 'media_required',
        severity: 'block',
        integrationId: 'int-1',
        providerIdentifier: 'instagram',
        field: 'media',
        params: { platform: 'Instagram' },
      },
    ]);
    expect(response.results[0].blocks).toEqual([
      'Should have at least one media',
    ]);
    expect(response.results[0].name).toBe('Connected account');
    expect(response.results[0].providerName).toBe('Instagram');
    expect(response.results[0].platform).toBe('Instagram');
    expect(response.blocking).toHaveLength(1);
  });

  it.each([
    {
      identifier: 'instagram',
      providerName: 'Instagram\n(Facebook Business)',
      accountName: 'Business account',
    },
    {
      identifier: 'instagram-standalone',
      providerName: 'Instagram\n(Standalone)',
      accountName: 'Standalone account',
    },
  ])(
    'returns the shared providerName for $identifier without using the account name',
    async ({ identifier, providerName, accountName }) => {
      const response = await runPreflight(
        [baseResult({ identifier, name: accountName })],
        [
          {
            integration: { id: 'int-1' },
            settings: {},
            value: [{ content: 'Caption', image: [] }],
          },
        ],
        { name: providerName }
      );

      expect(response.results[0]).toEqual(
        expect.objectContaining({
          identifier,
          name: accountName,
          providerName: 'Instagram',
          platform: 'Instagram',
        })
      );
    }
  );

  it('falls back to the provider identifier when the adapter is unavailable', async () => {
    const response = await runPreflight(
      [baseResult({ identifier: 'instagram-standalone' })],
      [
        {
          integration: { id: 'int-1' },
          settings: {},
          value: [{ content: 'Caption', image: [] }],
        },
      ],
      null
    );

    expect(response.results[0].providerName).toBe('instagram-standalone');
    expect(response.results[0].platform).toBe('instagram-standalone');
    expect(response.results[0].name).toBe('Connected account');
  });

  it('does not report a non-media provider error as missing media', async () => {
    const response = await runPreflight(
      [
        baseResult({
          identifier: 'gmb',
          errors: 'Event posts require an event title',
        }),
      ],
      [
        {
          integration: { id: 'int-1' },
          settings: { topicType: 'EVENT' },
          value: [{ content: 'Caption', image: [] }],
        },
      ],
      { name: 'Google Business' }
    );

    expect(response.results[0].findings).toEqual([
      {
        code: 'provider_error',
        severity: 'block',
        integrationId: 'int-1',
        providerIdentifier: 'gmb',
        params: {
          platform: 'Google Business',
          message: 'Event posts require an event title',
        },
      },
    ]);
    expect(response.results[0].findings[0].code).not.toBe('media_required');
    expect(response.results[0].blocks).toEqual([
      'Event posts require an event title',
    ]);
  });

  it('retains the provider reason for an incompatible attached media item', async () => {
    const response = await runPreflight(
      [
        baseResult({
          identifier: 'pinterest',
          errors:
            'If posting a video you have to also include a cover image as second media',
        }),
      ],
      [
        {
          integration: { id: 'int-1' },
          settings: {},
          value: [
            { content: 'Caption', image: [{ path: 'video.mp4' }] },
          ],
        },
      ],
      { name: 'Pinterest' }
    );

    expect(response.results[0].findings[0]).toEqual({
      code: 'media_invalid',
      severity: 'block',
      integrationId: 'int-1',
      providerIdentifier: 'pinterest',
      field: 'media',
      params: {
        platform: 'Pinterest',
        message:
          'If posting a video you have to also include a cover image as second media',
      },
    });
  });

  it('includes the failing settings field and current character count', async () => {
    const response = await runPreflight(
      [
        baseResult({
          identifier: 'dribbble',
          valid: false,
          settingsError: 'Title is required',
          settingsField: 'title',
          tooLong: true,
          characterCount: 2301,
        }),
      ],
      [
        {
          integration: { id: 'int-1' },
          settings: {},
          value: [{ content: 'Caption', image: [] }],
        },
      ],
      { name: 'Dribbble' }
    );

    expect(response.results[0].findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'too_long',
          severity: 'block',
          field: 'content',
          params: {
            platform: 'Dribbble',
            characterCount: 2301,
            maximumCharacters: 2200,
          },
        }),
        expect.objectContaining({
          code: 'invalid_settings',
          severity: 'block',
          field: 'title',
          params: { platform: 'Dribbble', message: 'Title is required' },
        }),
      ])
    );
    expect(response.results[0].characterCount).toBe(2301);
  });

  it('de-duplicates warnings repeated across thread items and media', async () => {
    const response = await runPreflight(
      [baseResult({ characterCount: 20 })],
      [
        {
          integration: { id: 'int-1' },
          settings: {},
          value: [
            {
              content: 'https://example.com/one',
              image: [{ path: 'one.png' }, { path: 'two.png' }],
            },
            {
              content: 'https://example.com/two',
              image: [{ path: 'three.png' }],
            },
          ],
        },
      ],
      { name: 'Instagram', maxMedia: 1 }
    );

    expect(response.results[0].findings.map((finding: any) => finding.code)).toEqual([
      'missing_alt_text',
      'too_many_media',
      'links_present',
    ]);
    expect(response.results[0].warnings).toEqual([
      'Some media items are missing alt text',
      'Platform supports max 1 media items',
      'Post contains links — ensure they are safe and functional',
    ]);
    expect(response.passed).toBe(false);
    expect(response.blocking).toHaveLength(0);
  });
});
