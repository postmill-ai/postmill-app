import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaService: vi.fn(),
}));

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/social-comments/social.comments.service',
  () => ({ SocialCommentsService: vi.fn() })
);

vi.mock('@postmill-ai/nestjs-libraries/services/email.service', () => ({
  EmailService: vi.fn(),
}));

import { CommentsActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/comments.activity';
import { getCommentRetentionCutoff } from '@postmill-ai/nestjs-libraries/database/prisma/social-comments/social.comments.retention';

const makePost = (overrides: any = {}) => ({
  id: 'post-1',
  releaseId: 'rel-1',
  integrationId: 'int-1',
  organizationId: 'org-1',
  integration: { id: 'int-1', providerIdentifier: 'mastodon' },
  ...overrides,
});

describe('CommentsActivity', () => {
  let activity: CommentsActivity;
  let organizationService: any;
  let providerConfigManager: any;
  let socialCommentsService: any;
  let webhooksService: any;
  let notificationService: any;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});

    organizationService = {
      getAllIds: vi
        .fn()
        .mockResolvedValue([{ id: 'org-1' }, { id: 'org-2' }]),
    };
    providerConfigManager = { ensureFresh: vi.fn().mockResolvedValue(undefined) };
    socialCommentsService = {
      syncComments: vi.fn().mockResolvedValue([]),
      classifyPostComments: vi.fn().mockResolvedValue(undefined),
      getPublishedPostsForSync: vi.fn().mockResolvedValue([]),
      findCommentsToPrune: vi.fn().mockResolvedValue([]),
      softDeleteCommentsByIds: vi.fn().mockResolvedValue(undefined),
      getPostsForCommentDigest: vi.fn().mockResolvedValue([]),
    };
    webhooksService = { dispatchEvent: vi.fn().mockResolvedValue(undefined) };
    notificationService = {
      notifyCommentDigest: vi.fn().mockResolvedValue(undefined),
      getCommentDigestLastNotifiedAt: vi.fn().mockResolvedValue(null),
    };

    activity = new CommentsActivity(
      organizationService as any,
      providerConfigManager,
      socialCommentsService,
      webhooksService as any,
      notificationService as any
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.COMMENTS_SWEEP_INTERVAL_MINUTES;
    delete process.env.SOCIAL_COMMENT_RETENTION_DAYS;
  });

  describe('getSweepIntervalMinutes', () => {
    it('defaults to 30', async () => {
      expect(await activity.getSweepIntervalMinutes()).toBe(30);
    });
    it('honors a valid env override', async () => {
      process.env.COMMENTS_SWEEP_INTERVAL_MINUTES = '45';
      expect(await activity.getSweepIntervalMinutes()).toBe(45);
    });
    it('falls back to 30 on invalid env', async () => {
      process.env.COMMENTS_SWEEP_INTERVAL_MINUTES = 'nonsense';
      expect(await activity.getSweepIntervalMinutes()).toBe(30);
    });
  });

  describe('getAllOrganizationIds', () => {
    it('maps org rows to ids', async () => {
      expect(await activity.getAllOrganizationIds()).toEqual(['org-1', 'org-2']);
      expect(organizationService.getAllIds).toHaveBeenCalled();
    });
  });

  describe('pruneComments', () => {
    it('soft-deletes comments older than the retention window', async () => {
      socialCommentsService.findCommentsToPrune
        .mockResolvedValueOnce([{ id: 'c1' }, { id: 'c2' }])
        .mockResolvedValueOnce([]);

      await activity.pruneComments('org-1');
      expect(socialCommentsService.findCommentsToPrune).toHaveBeenCalled();
      expect(socialCommentsService.softDeleteCommentsByIds).toHaveBeenCalledWith(
        ['c1', 'c2'],
        'org-1'
      );
    });

    it('handles empty result without error', async () => {
      await activity.pruneComments('org-1');
      expect(socialCommentsService.softDeleteCommentsByIds).not.toHaveBeenCalled();
    });

    it('prunes with the same cutoff parser as comment sync', async () => {
      vi.useFakeTimers({ now: new Date('2026-12-12T12:00:00.000Z') });
      process.env.SOCIAL_COMMENT_RETENTION_DAYS = '1e1';
      await activity.pruneComments('org-1');
      const expectedCutoff = getCommentRetentionCutoff();
      expect(expectedCutoff.toISOString()).toBe('2026-12-02T12:00:00.000Z');
      expect(socialCommentsService.findCommentsToPrune).toHaveBeenCalledWith(
        'org-1',
        expectedCutoff,
        1000
      );
    });

    it('honours a fractional retention window instead of truncating it', async () => {
      vi.useFakeTimers({ now: new Date('2026-12-12T12:00:00.000Z') });
      process.env.SOCIAL_COMMENT_RETENTION_DAYS = '1.9';

      await activity.pruneComments('org-1');

      const [, cutoff] = socialCommentsService.findCommentsToPrune.mock.calls[0];
      // 1.9 days = 45.6 hours before the fixed clock.
      expect(cutoff.toISOString()).toBe('2026-12-10T14:24:00.000Z');
      expect(cutoff.getTime()).toBeLessThan(Date.now());
    });

    it.each(['-1', 'abc', 'Infinity', '1e20'])(
      'falls back to the 90-day default for an unusable retention value "%s"',
      async (raw) => {
        vi.useFakeTimers({ now: new Date('2026-12-12T12:00:00.000Z') });
        process.env.SOCIAL_COMMENT_RETENTION_DAYS = raw;

        await activity.pruneComments('org-1');

        const [, cutoff] = socialCommentsService.findCommentsToPrune.mock.calls[0];
        expect(cutoff.toISOString()).toBe('2026-09-13T12:00:00.000Z');
      }
    );
  });

  describe('syncPostComments', () => {
    it('ensures provider config is fresh', async () => {
      await activity.syncPostComments('org-1', 30);
      expect(providerConfigManager.ensureFresh).toHaveBeenCalled();
    });

    it('skips posts with missing releaseId and delegates the rest to the service', async () => {
      socialCommentsService.getPublishedPostsForSync.mockResolvedValue([
        makePost({ id: 'p1' }),
        makePost({ id: 'p2', releaseId: 'missing' }),
        makePost({ id: 'p3', releaseId: null }),
      ]);

      await activity.syncPostComments('org-1', 30);

      expect(socialCommentsService.syncComments).toHaveBeenCalledTimes(1);
      expect(socialCommentsService.syncComments).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({ id: 'p1' })
      );
    });

    it('isolates per-post failures so one channel cannot abort the org sweep', async () => {
      socialCommentsService.getPublishedPostsForSync.mockResolvedValue([
        makePost({ id: 'p1' }),
        makePost({ id: 'p2' }),
      ]);
      socialCommentsService.syncComments
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce(undefined);

      await activity.syncPostComments('org-1', 30);

      expect(socialCommentsService.syncComments).toHaveBeenCalledTimes(2);
      expect(Logger.prototype.error).toHaveBeenCalled();
    });

    it('calls classifyPostComments after a successful sync and swallows classification errors', async () => {
      socialCommentsService.getPublishedPostsForSync.mockResolvedValue([
        makePost({ id: 'p1' }),
      ]);
      socialCommentsService.classifyPostComments.mockRejectedValueOnce(
        new Error('classify boom'),
      );

      await activity.syncPostComments('org-1', 30);

      expect(socialCommentsService.syncComments).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({ id: 'p1' }),
      );
      expect(socialCommentsService.classifyPostComments).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({ id: 'p1' }),
      );
      // Activity must not throw even though classification failed.
      expect(Logger.prototype.error).not.toHaveBeenCalled();
    });
  });

  describe('comment.new webhooks', () => {
    it('returns new IDs produced by each synced post', async () => {
      socialCommentsService.getPublishedPostsForSync.mockResolvedValue([makePost()]);
      socialCommentsService.syncComments.mockResolvedValue(['new-1', 'new-2']);

      await expect(activity.syncPostCommentsPage('org-1', 30)).resolves.toEqual({
        processed: 1,
        nextCursor: undefined,
        newCommentIds: ['new-1', 'new-2'],
      });
    });

    it('dispatches one batch for exactly the new IDs', async () => {
      await activity.dispatchWebhookForComments('org-1', ['new-1', 'new-2']);

      expect(webhooksService.dispatchEvent).toHaveBeenCalledWith('org-1', 'comment.new', {
        batchSize: 2,
        commentIds: ['new-1', 'new-2'],
        timeframe: 'last_sync',
      });
    });

    it('does not dispatch a batch when no comments were inserted', async () => {
      await activity.dispatchWebhookForComments('org-1', []);

      expect(webhooksService.dispatchEvent).not.toHaveBeenCalled();
    });
  });

  describe('notifyNewComments', () => {
    it('uses the notification stack for comment backlog alerts before sending email digests', async () => {
      socialCommentsService.getPostsForCommentDigest.mockResolvedValue([
        {
          id: 'post-1',
          content: 'Published post',
          socialComments: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }, { id: 'c5' }],
          _count: { socialComments: 6 },
          integration: { name: 'Mastodon' },
        },
      ]);

      await activity.notifyNewComments('org-1');

      expect(notificationService.notifyCommentDigest).toHaveBeenCalledWith(
        'org-1',
        6,
        expect.any(Array),
        expect.any(Date)
      );
    });

    it('starts after the last successful notification to avoid repeating comments', async () => {
      const lastNotifiedAt = new Date('2099-01-01T00:00:00.000Z');
      notificationService.getCommentDigestLastNotifiedAt.mockResolvedValue(lastNotifiedAt);
      socialCommentsService.getPostsForCommentDigest.mockResolvedValue([]);

      await activity.notifyNewComments('org-1');

      expect(socialCommentsService.getPostsForCommentDigest).toHaveBeenCalledWith('org-1', lastNotifiedAt);
      expect(notificationService.notifyCommentDigest).not.toHaveBeenCalled();
    });
  });
});
