import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DigestActivity } from './digest.activity';
import { NotificationDigestService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-digest.service';
import { NotificationPreferenceService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-preference.service';
import { EmailService } from '@postmill-ai/nestjs-libraries/services/email.service';

type PendingRow = {
  id: string;
  title: string;
  message: string;
  html: string | null;
  category: string;
  createdAt: Date;
  deliveryId: string;
  deliveryEnqueuedAt: Date | null;
};

const pendingRow = (overrides: Partial<PendingRow> = {}): PendingRow => ({
  id: 'q-1',
  title: 'T1',
  message: 'M1',
  html: null,
  category: 'comments',
  createdAt: new Date(),
  deliveryId: 'delivery-1',
  deliveryEnqueuedAt: null,
  ...overrides,
});

const makePreferences = (
  overrides: {
    masters?: Record<string, boolean>;
    categories?: Record<string, Record<string, boolean>>;
    digestFrequency?: string;
  } = {}
) =>
  ({
    masters: { email: true, push: true, inApp: true, ...overrides.masters },
    categories: {
      post_published: { email: true, push: false, inApp: true },
      post_failed: { email: true, push: true, inApp: true },
      channels: { email: true, push: true, inApp: true },
      comments: { email: true, push: false, inApp: true },
      budget: { email: true, push: false, inApp: true },
      media: { email: false, push: false, inApp: true },
      announcements: { email: true, push: false, inApp: true },
      streak: { email: true, push: false, inApp: true },
      agent: { email: false, push: false, inApp: false },
      analytics: { email: true, push: false, inApp: true },
      ...overrides.categories,
    },
    digestFrequency: overrides.digestFrequency ?? 'daily',
  }) as any;

describe('DigestActivity', () => {
  let activity: DigestActivity;
  let digestService: NotificationDigestService;
  let preferenceService: NotificationPreferenceService;
  let emailService: EmailService;

  beforeEach(() => {
    digestService = {
      claimPendingForUser: vi.fn(),
      getOrganizationIdsForUser: vi.fn().mockResolvedValue(['org-1']),
      deleteForUser: vi.fn().mockResolvedValue(undefined),
      markDeliveryEnqueued: vi.fn().mockResolvedValue(undefined),
      deleteByDeliveryId: vi.fn().mockResolvedValue(undefined),
    } as unknown as NotificationDigestService;

    preferenceService = {
      getPreferencesByDigestFrequency: vi.fn(),
      getPreferences: vi.fn().mockResolvedValue(makePreferences()),
    } as unknown as NotificationPreferenceService;

    emailService = {
      sendEmail: vi.fn().mockResolvedValue(undefined),
    } as unknown as EmailService;

    activity = new DigestActivity(digestService, preferenceService, emailService);
  });

  it('sends pending digests to users with the matching frequency', async () => {
    vi.mocked(preferenceService.getPreferencesByDigestFrequency).mockResolvedValue([
      { userId: 'user-1', user: { email: 'a@b.com' } },
      { userId: 'user-2', user: { email: 'c@d.com' } },
    ]);

    vi.mocked(digestService.getOrganizationIdsForUser).mockImplementation(async (userId: string) => {
      return userId === 'user-1' ? ['org-1'] : [];
    });

    vi.mocked(digestService.claimPendingForUser).mockImplementation(
      async (userId: string, organizationId: string) => {
        if (userId === 'user-1' && organizationId === 'org-1') {
          return [pendingRow()] as any;
        }
        return [];
      }
    );

    const result = await activity.sendPendingDigests('daily');

    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(digestService.claimPendingForUser).toHaveBeenCalledWith('user-1', 'org-1');
    expect(emailService.sendEmail).toHaveBeenCalledWith(
      'a@b.com',
      '[Postmill] Daily digest',
      '<p><strong>T1</strong><br/>M1</p>',
      'top',
      undefined,
      'digest_delivery_delivery-1'
    );
    expect(digestService.markDeliveryEnqueued).toHaveBeenCalledWith('delivery-1');
    expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1');
  });

  it('uses html when present', async () => {
    vi.mocked(preferenceService.getPreferencesByDigestFrequency).mockResolvedValue([
      { userId: 'user-1', user: { email: 'a@b.com' } },
    ]);
    vi.mocked(preferenceService.getPreferences).mockResolvedValue(
      makePreferences({ digestFrequency: 'weekly' })
    );
    vi.mocked(digestService.getOrganizationIdsForUser).mockResolvedValue(['org-1']);
    vi.mocked(digestService.claimPendingForUser).mockResolvedValue([
      pendingRow({ html: '<h1>Rich</h1>' }),
    ] as any);

    await activity.sendPendingDigests('weekly');

    expect(digestService.claimPendingForUser).toHaveBeenCalledWith('user-1', 'org-1');
    expect(emailService.sendEmail).toHaveBeenCalledWith(
      'a@b.com',
      '[Postmill] Weekly digest',
      '<h1>Rich</h1>',
      'top',
      undefined,
      'digest_delivery_delivery-1'
    );
  });

  it('counts failures without stopping', async () => {
    vi.mocked(preferenceService.getPreferencesByDigestFrequency).mockResolvedValue([
      { userId: 'user-1', user: { email: 'a@b.com' } },
    ]);
    vi.mocked(digestService.getOrganizationIdsForUser).mockResolvedValue(['org-1']);
    vi.mocked(digestService.claimPendingForUser).mockRejectedValue(new Error('db down'));

    const result = await activity.sendPendingDigests('daily');

    expect(result).toEqual({ sent: 0, failed: 1 });
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  describe('fan-out helpers (I-01)', () => {
    it('getPendingDigestTargets flattens users by organization', async () => {
      vi.mocked(preferenceService.getPreferencesByDigestFrequency).mockResolvedValue([
        { userId: 'user-1', user: { email: 'a@b.com' } },
        { userId: 'user-2', user: { email: 'c@d.com' } },
      ]);
      vi.mocked(digestService.getOrganizationIdsForUser).mockImplementation(async (userId: string) => {
        return userId === 'user-1' ? ['org-1', 'org-2'] : [];
      });

      const targets = await activity.getPendingDigestTargets('daily');

      expect(targets).toEqual([
        { userId: 'user-1', email: 'a@b.com', organizationId: 'org-1' },
        { userId: 'user-1', email: 'a@b.com', organizationId: 'org-2' },
      ]);
    });

    it('sendOneDigest sends and deletes when pending items exist', async () => {
      vi.mocked(digestService.claimPendingForUser).mockResolvedValue([
        pendingRow({ id: 'q-2', title: 'T2', message: 'M2' }),
      ] as any);

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: true });
      expect(emailService.sendEmail).toHaveBeenCalledWith(
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>T2</strong><br/>M2</p>',
        'top',
        undefined,
        'digest_delivery_delivery-1'
      );
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledWith('delivery-1');
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1');
    });

    it('sendOneDigest returns sent:false when no pending items exist', async () => {
      vi.mocked(digestService.claimPendingForUser).mockResolvedValue([]);

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: false });
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });

    it('does not enqueue again when a retry only has to finish cleanup', async () => {
      const batch = pendingRow();
      vi.mocked(digestService.claimPendingForUser)
        .mockResolvedValueOnce([batch] as any)
        .mockResolvedValueOnce([{ ...batch, deliveryEnqueuedAt: new Date() }] as any);
      vi.mocked(digestService.deleteByDeliveryId)
        .mockRejectedValueOnce(new Error('delete failed'))
        .mockResolvedValueOnce(undefined);

      await expect(
        activity.sendOneDigest({
          userId: 'user-1',
          email: 'a@b.com',
          organizationId: 'org-1',
          frequency: 'daily',
        })
      ).rejects.toThrow('delete failed');

      expect(emailService.sendEmail).toHaveBeenCalledTimes(1);

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: true });
      expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledTimes(1);
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledTimes(2);
    });

    it('reuses the same event id when enqueueing itself failed', async () => {
      vi.mocked(digestService.claimPendingForUser).mockResolvedValue([pendingRow()] as any);
      vi.mocked(emailService.sendEmail)
        .mockRejectedValueOnce(new Error('enqueue failed'))
        .mockResolvedValueOnce(undefined);

      await expect(
        activity.sendOneDigest({
          userId: 'user-1',
          email: 'a@b.com',
          organizationId: 'org-1',
          frequency: 'daily',
        })
      ).rejects.toThrow('enqueue failed');

      expect(digestService.markDeliveryEnqueued).not.toHaveBeenCalled();
      expect(digestService.deleteByDeliveryId).not.toHaveBeenCalled();

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: true });
      expect(emailService.sendEmail).toHaveBeenNthCalledWith(
        1,
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>T1</strong><br/>M1</p>',
        'top',
        undefined,
        'digest_delivery_delivery-1'
      );
      expect(emailService.sendEmail).toHaveBeenNthCalledWith(
        2,
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>T1</strong><br/>M1</p>',
        'top',
        undefined,
        'digest_delivery_delivery-1'
      );
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledWith('delivery-1');
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1');
    });
  });

  describe('drain-time eligibility (KAN-1123)', () => {
    it('does not email an organization the recipient has left, and drops its queue rows', async () => {
      vi.mocked(digestService.getOrganizationIdsForUser).mockResolvedValue(['org-2']);

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: false });
      expect(digestService.claimPendingForUser).not.toHaveBeenCalled();
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(digestService.deleteForUser).toHaveBeenCalledWith('user-1', 'org-1');
    });

    it('does not email when the email master was disabled after enqueueing, and drops the queue', async () => {
      vi.mocked(preferenceService.getPreferences).mockResolvedValue(
        makePreferences({ masters: { email: false } })
      );

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: false });
      expect(digestService.claimPendingForUser).not.toHaveBeenCalled();
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(digestService.deleteForUser).toHaveBeenCalledWith('user-1', 'org-1');
    });

    it('sends only categories whose email toggle is still enabled, discarding the rest', async () => {
      vi.mocked(preferenceService.getPreferences).mockResolvedValue(
        makePreferences({
          categories: {
            comments: { email: false, push: false, inApp: true },
            analytics: { email: true, push: false, inApp: true },
          },
        })
      );
      vi.mocked(digestService.claimPendingForUser).mockResolvedValue([
        pendingRow({ id: 'q-comment', title: 'Comment', message: 'C', category: 'comments' }),
        pendingRow({ id: 'q-analytics', title: 'Analytics', message: 'A', category: 'analytics' }),
      ] as any);

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: true });
      expect(emailService.sendEmail).toHaveBeenCalledWith(
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>Analytics</strong><br/>A</p>',
        'top',
        undefined,
        'digest_delivery_delivery-1'
      );
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledWith('delivery-1');
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1');
    });

    it('does not email when every queued category is disabled, and discards those rows', async () => {
      vi.mocked(preferenceService.getPreferences).mockResolvedValue(
        makePreferences({
          categories: {
            comments: { email: false, push: false, inApp: true },
          },
        })
      );
      vi.mocked(digestService.claimPendingForUser).mockResolvedValue([
        pendingRow({ id: 'q-comment', title: 'Comment', message: 'C', category: 'comments' }),
      ] as any);

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: false });
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(digestService.markDeliveryEnqueued).not.toHaveBeenCalled();
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1');
    });

    it('does not send a digest for a frequency the recipient no longer uses', async () => {
      vi.mocked(preferenceService.getPreferences).mockResolvedValue(
        makePreferences({ digestFrequency: 'never' })
      );

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: false });
      expect(digestService.claimPendingForUser).not.toHaveBeenCalled();
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(digestService.deleteForUser).not.toHaveBeenCalled();
    });
  });
});
