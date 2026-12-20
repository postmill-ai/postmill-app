import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DigestActivity } from './digest.activity';
import {
  DIGEST_DELIVERY_CLAIM_LEASE_MS,
  NotificationDigestService,
} from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-digest.service';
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
  deliveryClaimToken: string;
  deliveryLeaseUntil: Date | null;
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
  deliveryClaimToken: 'claim-1',
  deliveryLeaseUntil: new Date(Date.now() + 60_000),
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
      releaseDeliveryClaim: vi.fn().mockResolvedValue(undefined),
      withDeliveryClaimLease: vi.fn(async (_deliveryId: string, _claimToken: string, send: () => Promise<unknown>) => send()),
    } as unknown as NotificationDigestService;

    preferenceService = {
      getPreferencesByDigestFrequency: vi.fn(),
      getPreferences: vi.fn().mockResolvedValue(makePreferences()),
    } as unknown as NotificationPreferenceService;

    emailService = {
      sendEmailSync: vi.fn().mockResolvedValue({ status: 'sent', logId: 'log-1' }),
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

    vi.mocked(digestService.claimPendingForUser)
      .mockResolvedValueOnce([pendingRow()] as any)
      .mockResolvedValue([]);

    const result = await activity.sendPendingDigests('daily');

    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(digestService.claimPendingForUser).toHaveBeenCalledWith(
      'user-1',
      'org-1',
      undefined
    );
    expect(emailService.sendEmailSync).toHaveBeenCalledWith(
      'a@b.com',
      '[Postmill] Daily digest',
      '<p><strong>T1</strong><br/>M1</p>',
      undefined,
      undefined,
      'digest_delivery_delivery-1'
    );
    expect(digestService.markDeliveryEnqueued).toHaveBeenCalledWith('delivery-1', 'claim-1');
    expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1', 'claim-1');
  });

  it('KAN-1401: escapes queued title and message markup in the digest HTML', async () => {
    vi.mocked(preferenceService.getPreferencesByDigestFrequency).mockResolvedValue([
      { userId: 'user-1', user: { email: 'a@b.com' } },
    ]);
    vi.mocked(digestService.getOrganizationIdsForUser).mockResolvedValue(['org-1']);
    vi.mocked(digestService.claimPendingForUser)
      .mockResolvedValueOnce([
        pendingRow({
          title: '<img src="https://attacker.example/p">',
          message: '<script>alert(1)</script> & more',
          category: 'channels',
        }),
      ] as any)
      .mockResolvedValue([]);

    await activity.sendPendingDigests('daily');

    const body = vi.mocked(emailService.sendEmailSync).mock.calls[0][2] as string;
    expect(body).toBe(
      '<p><strong>&lt;img src=&quot;https://attacker.example/p&quot;&gt;</strong><br/>&lt;script&gt;alert(1)&lt;/script&gt; &amp; more</p>'
    );
    expect(body).not.toContain('<img');
    expect(body).not.toContain('<script>');
  });

  it('uses html when present', async () => {
    vi.mocked(preferenceService.getPreferencesByDigestFrequency).mockResolvedValue([
      { userId: 'user-1', user: { email: 'a@b.com' } },
    ]);
    vi.mocked(preferenceService.getPreferences).mockResolvedValue(
      makePreferences({ digestFrequency: 'weekly' })
    );
    vi.mocked(digestService.getOrganizationIdsForUser).mockResolvedValue(['org-1']);
    vi.mocked(digestService.claimPendingForUser)
      .mockResolvedValueOnce([
        pendingRow({ html: '<h1>Rich</h1>' }),
      ] as any)
      .mockResolvedValue([]);

    await activity.sendPendingDigests('weekly');

    expect(digestService.claimPendingForUser).toHaveBeenCalledWith(
      'user-1',
      'org-1',
      undefined
    );
    expect(emailService.sendEmailSync).toHaveBeenCalledWith(
      'a@b.com',
      '[Postmill] Weekly digest',
      '<h1>Rich</h1>',
      undefined,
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
    expect(emailService.sendEmailSync).not.toHaveBeenCalled();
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

    it('getPendingDigestTargets narrows the instant sweep to users with queued rows', async () => {
      vi.mocked(preferenceService.getPreferencesByDigestFrequency).mockResolvedValue([
        { userId: 'user-1', user: { email: 'a@b.com' } },
      ]);
      vi.mocked(digestService.getOrganizationIdsForUser).mockResolvedValue(['org-1']);

      const targets = await activity.getPendingDigestTargets('instant');

      expect(preferenceService.getPreferencesByDigestFrequency).toHaveBeenCalledWith(
        'instant',
        { requirePendingQueue: true }
      );
      expect(targets).toEqual([
        { userId: 'user-1', email: 'a@b.com', organizationId: 'org-1' },
      ]);
    });

    it('sendOneDigest delivers stranded instant rows as a one-off digest exactly once', async () => {
      vi.mocked(preferenceService.getPreferences).mockResolvedValue(
        makePreferences({ digestFrequency: 'instant' })
      );
      vi.mocked(digestService.claimPendingForUser)
        .mockResolvedValueOnce([pendingRow({ id: 'q-leftover' })] as any)
        .mockResolvedValue([]);

      const target = {
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'instant' as const,
      };
      const first = await activity.sendOneDigest(target);
      const second = await activity.sendOneDigest(target);

      expect(first).toEqual({ sent: true });
      expect(second).toEqual({ sent: false });
      expect(emailService.sendEmailSync).toHaveBeenCalledTimes(1);
      expect(emailService.sendEmailSync).toHaveBeenCalledWith(
        'a@b.com',
        '[Postmill] Notifications digest',
        '<p><strong>T1</strong><br/>M1</p>',
        undefined,
        undefined,
        'digest_delivery_delivery-1'
      );
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledWith('delivery-1', 'claim-1');
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledTimes(1);
    });

    it('sendOneDigest sends and deletes when pending items exist', async () => {
      vi.mocked(digestService.claimPendingForUser)
        .mockResolvedValueOnce([
          pendingRow({ id: 'q-2', title: 'T2', message: 'M2' }),
        ] as any)
        .mockResolvedValue([]);

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: true });
      expect(emailService.sendEmailSync).toHaveBeenCalledWith(
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>T2</strong><br/>M2</p>',
        undefined,
        undefined,
        'digest_delivery_delivery-1'
      );
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledWith('delivery-1', 'claim-1');
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1', 'claim-1');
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
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
    });

    it('does not send again when a retry only has to finish cleanup', async () => {
      const batch = pendingRow();
      vi.mocked(digestService.claimPendingForUser)
        .mockResolvedValueOnce([batch] as any)
        .mockResolvedValueOnce([{ ...batch, deliveryEnqueuedAt: new Date() }] as any)
        .mockResolvedValue([]);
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

      expect(emailService.sendEmailSync).toHaveBeenCalledTimes(1);

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: true });
      expect(emailService.sendEmailSync).toHaveBeenCalledTimes(1);
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledTimes(1);
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledTimes(2);
      expect(digestService.releaseDeliveryClaim).toHaveBeenCalledWith('delivery-1', 'claim-1');
    });

    it('reuses the same delivery key when delivery failed', async () => {
      vi.mocked(digestService.claimPendingForUser)
        .mockResolvedValueOnce([pendingRow()] as any)
        .mockResolvedValueOnce([pendingRow()] as any)
        .mockResolvedValue([]);
      vi.mocked(emailService.sendEmailSync)
        .mockRejectedValueOnce(new Error('provider down'))
        .mockResolvedValueOnce({ status: 'sent', logId: 'log-1' });

      await expect(
        activity.sendOneDigest({
          userId: 'user-1',
          email: 'a@b.com',
          organizationId: 'org-1',
          frequency: 'daily',
        })
      ).rejects.toThrow('provider down');

      expect(digestService.markDeliveryEnqueued).not.toHaveBeenCalled();
      expect(digestService.deleteByDeliveryId).not.toHaveBeenCalled();
      expect(digestService.releaseDeliveryClaim).toHaveBeenCalledWith('delivery-1', 'claim-1');

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: true });
      expect(emailService.sendEmailSync).toHaveBeenNthCalledWith(
        1,
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>T1</strong><br/>M1</p>',
        undefined,
        undefined,
        'digest_delivery_delivery-1'
      );
      expect(emailService.sendEmailSync).toHaveBeenNthCalledWith(
        2,
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>T1</strong><br/>M1</p>',
        undefined,
        undefined,
        'digest_delivery_delivery-1'
      );
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledWith('delivery-1', 'claim-1');
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1', 'claim-1');
    });

    it('KAN-2791: deletes the batch when the send returns undefined and does not block later rows', async () => {
      vi.mocked(digestService.claimPendingForUser)
        .mockResolvedValueOnce([
          pendingRow({ id: 'q-3', title: 'T3', message: 'M3' }),
        ] as any)
        .mockResolvedValueOnce([
          pendingRow({
            id: 'q-4',
            title: 'T4',
            message: 'M4',
            deliveryId: 'delivery-2',
          }),
        ] as any)
        .mockResolvedValue([]);
      vi.mocked(emailService.sendEmailSync)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ status: 'sent', logId: 'log-2' });

      const target = {
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily' as const,
      };
      const first = await activity.sendOneDigest(target);

      expect(first).toEqual({ sent: false });
      expect(emailService.sendEmailSync).toHaveBeenCalledTimes(1);
      expect(digestService.markDeliveryEnqueued).not.toHaveBeenCalled();
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1', 'claim-1');
      expect(digestService.releaseDeliveryClaim).not.toHaveBeenCalled();

      const second = await activity.sendOneDigest(target);

      expect(second).toEqual({ sent: true });
      expect(emailService.sendEmailSync).toHaveBeenCalledTimes(2);
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledWith('delivery-2', 'claim-1');
      expect(digestService.deleteByDeliveryId).toHaveBeenLastCalledWith('delivery-2', 'claim-1');
    });

    it('KAN-2791: deletes a synthetic placeholder-recipient batch without calling the provider', async () => {
      vi.mocked(digestService.claimPendingForUser).mockResolvedValue([
        pendingRow({ id: 'q-synthetic', title: 'T-synthetic', message: 'M-synthetic' }),
      ] as any);
      vi.mocked(emailService.sendEmailSync).mockRejectedValue(
        new Error('provider rejected undeliverable domain')
      );

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'fb_1@facebook.login.postmill.local',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: false });
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
      expect(digestService.markDeliveryEnqueued).not.toHaveBeenCalled();
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith(
        'delivery-1',
        'claim-1'
      );
      expect(digestService.releaseDeliveryClaim).not.toHaveBeenCalled();
    });

    it('KAN-2791: releases the claim when deleting a synthetic placeholder batch fails', async () => {
      vi.mocked(digestService.claimPendingForUser).mockResolvedValue([
        pendingRow({ id: 'q-synthetic-fail' }),
      ] as any);
      vi.mocked(digestService.deleteByDeliveryId).mockRejectedValue(
        new Error('delete failed')
      );

      await expect(
        activity.sendOneDigest({
          userId: 'user-1',
          email: 'fb_1@facebook.login.postmill.local',
          organizationId: 'org-1',
          frequency: 'daily',
        })
      ).rejects.toThrow('delete failed');

      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
      expect(digestService.releaseDeliveryClaim).toHaveBeenCalledWith(
        'delivery-1',
        'claim-1'
      );
    });

    it('keeps the claimed batch when delivery is skipped', async () => {
      vi.mocked(digestService.claimPendingForUser)
        .mockResolvedValueOnce([
          pendingRow({ id: 'q-3', title: 'T3', message: 'M3' }),
        ] as any)
        .mockResolvedValue([]);
      vi.mocked(emailService.sendEmailSync).mockResolvedValue({
        status: 'skipped',
        logId: 'log-skip',
      });

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: false });
      expect(emailService.sendEmailSync).toHaveBeenCalledTimes(1);
      expect(digestService.markDeliveryEnqueued).not.toHaveBeenCalled();
      expect(digestService.deleteByDeliveryId).not.toHaveBeenCalled();
      expect(digestService.releaseDeliveryClaim).toHaveBeenCalledWith('delivery-1', 'claim-1');
    });

    it('counts a terminal delivery failure and leaves the batch for the next sweep', async () => {
      vi.mocked(preferenceService.getPreferencesByDigestFrequency).mockResolvedValue([
        { userId: 'user-1', user: { email: 'a@b.com' } },
      ]);
      vi.mocked(digestService.getOrganizationIdsForUser).mockResolvedValue(['org-1']);
      vi.mocked(digestService.claimPendingForUser).mockResolvedValue([
        pendingRow({ id: 'q-5', title: 'T5', message: 'M5' }),
      ] as any);
      vi.mocked(emailService.sendEmailSync).mockRejectedValue(new Error('provider down'));

      const result = await activity.sendPendingDigests('daily');

      expect(result).toEqual({ sent: 0, failed: 1 });
      expect(digestService.markDeliveryEnqueued).not.toHaveBeenCalled();
      expect(digestService.deleteByDeliveryId).not.toHaveBeenCalled();
      expect(digestService.releaseDeliveryClaim).toHaveBeenCalledWith('delivery-1', 'claim-1');
    });

    it('does not mask the provider error when releasing the claim also fails', async () => {
      vi.mocked(digestService.claimPendingForUser).mockResolvedValue([pendingRow()] as any);
      vi.mocked(emailService.sendEmailSync).mockRejectedValue(new Error('provider down'));
      vi.mocked(digestService.releaseDeliveryClaim).mockRejectedValue(
        new Error('release failed')
      );

      await expect(
        activity.sendOneDigest({
          userId: 'user-1',
          email: 'a@b.com',
          organizationId: 'org-1',
          frequency: 'daily',
        })
      ).rejects.toThrow('provider down');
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
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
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
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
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
      vi.mocked(digestService.claimPendingForUser)
        .mockResolvedValueOnce([
          pendingRow({ id: 'q-comment', title: 'Comment', message: 'C', category: 'comments' }),
          pendingRow({ id: 'q-analytics', title: 'Analytics', message: 'A', category: 'analytics' }),
        ] as any)
        .mockResolvedValue([]);

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: true });
      expect(emailService.sendEmailSync).toHaveBeenCalledWith(
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>Analytics</strong><br/>A</p>',
        undefined,
        undefined,
        'digest_delivery_delivery-1'
      );
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledWith('delivery-1', 'claim-1');
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1', 'claim-1');
    });

    it('does not email when every queued category is disabled, and discards those rows', async () => {
      vi.mocked(preferenceService.getPreferences).mockResolvedValue(
        makePreferences({
          categories: {
            comments: { email: false, push: false, inApp: true },
          },
        })
      );
      vi.mocked(digestService.claimPendingForUser)
        .mockResolvedValueOnce([
          pendingRow({ id: 'q-comment', title: 'Comment', message: 'C', category: 'comments' }),
        ] as any)
        .mockResolvedValue([]);

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: false });
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
      expect(digestService.markDeliveryEnqueued).not.toHaveBeenCalled();
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1', 'claim-1');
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
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
      expect(digestService.deleteForUser).not.toHaveBeenCalled();
    });

    it('does not enqueue again when a retry only has to finish cleanup', async () => {
      const batch = pendingRow();
      vi.mocked(digestService.claimPendingForUser)
        .mockResolvedValueOnce([batch] as any)
        .mockResolvedValueOnce([{ ...batch, deliveryEnqueuedAt: new Date() }] as any)
        .mockResolvedValue([]);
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

      expect(emailService.sendEmailSync).toHaveBeenCalledTimes(1);

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: true });
      expect(emailService.sendEmailSync).toHaveBeenCalledTimes(1);
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledTimes(1);
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledTimes(2);
      expect(digestService.releaseDeliveryClaim).toHaveBeenCalledWith('delivery-1', 'claim-1');
    });

    it('reuses the same event id when enqueueing itself failed', async () => {
      vi.mocked(digestService.claimPendingForUser)
        .mockResolvedValueOnce([pendingRow()] as any)
        .mockResolvedValueOnce([pendingRow()] as any)
        .mockResolvedValue([]);
      vi.mocked(emailService.sendEmailSync)
        .mockRejectedValueOnce(new Error('enqueue failed'))
        .mockResolvedValueOnce({ status: 'sent', logId: 'log-1' });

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
      expect(digestService.releaseDeliveryClaim).toHaveBeenCalledWith('delivery-1', 'claim-1');

      const result = await activity.sendOneDigest({
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      });

      expect(result).toEqual({ sent: true });
      expect(emailService.sendEmailSync).toHaveBeenNthCalledWith(
        1,
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>T1</strong><br/>M1</p>',
        undefined,
        undefined,
        'digest_delivery_delivery-1'
      );
      expect(emailService.sendEmailSync).toHaveBeenNthCalledWith(
        2,
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>T1</strong><br/>M1</p>',
        undefined,
        undefined,
        'digest_delivery_delivery-1'
      );
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledWith('delivery-1', 'claim-1');
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1', 'claim-1');
    });
  });
});


describe('DigestActivity claim lease heartbeat', () => {
  type FakeRow = {
    id: string;
    userId: string;
    organizationId: string;
    title: string;
    message: string;
    html: string | null;
    category: string;
    createdAt: Date;
    deliveryId: string | null;
    deliveryEnqueuedAt: Date | null;
    deliveryClaimToken: string | null;
    deliveryLeaseUntil: Date | null;
  };

  const matchesWhere = (row: FakeRow, where: Record<string, any>): boolean => {
    for (const [key, value] of Object.entries(where)) {
      if (key === 'organization') {
        // Relation eligibility is exercised by the real integration spec.
        continue;
      }
      if (key === 'OR') {
        if (!(value as Array<Record<string, any>>).some((clause) => matchesWhere(row, clause))) {
          return false;
        }
        continue;
      }
      const current = (row as Record<string, any>)[key];
      if (value === null) {
        if (current !== null) return false;
      } else if (value instanceof Date) {
        if (!(current instanceof Date) || current.getTime() !== value.getTime()) return false;
      } else if (typeof value === 'object' && value !== null) {
        if ('not' in value) {
          if (current === value.not) return false;
        } else if ('in' in value) {
          if (!(value.in as any[]).includes(current)) return false;
        } else if ('lte' in value) {
          if (!(current instanceof Date) || current.getTime() > (value.lte as Date).getTime()) {
            return false;
          }
        } else {
          return false;
        }
      } else if (current !== value) {
        return false;
      }
    }
    return true;
  };

  const sortRows = (rows: FakeRow[]) =>
    rows.sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.id.localeCompare(b.id)
    );

  const makeFakeModel = (rows: FakeRow[]) => ({
    findFirst: vi.fn(async ({ where }: { where: Record<string, any> }) => {
      const found = sortRows(rows.filter((row) => matchesWhere(row, where)));
      if (!found[0]) return null;
      return {
        deliveryId: found[0].deliveryId,
        deliveryClaimToken: found[0].deliveryClaimToken,
        deliveryLeaseUntil: found[0].deliveryLeaseUntil,
      };
    }),
    findMany: vi.fn(async ({ where }: { where: Record<string, any> }) =>
      sortRows(rows.filter((row) => matchesWhere(row, where))).map((row) => ({
        ...row,
      }))
    ),
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: Record<string, any>;
        data: Record<string, any>;
      }) => {
        const matched = rows.filter((row) => matchesWhere(row, where));
        for (const row of matched) Object.assign(row, data);
        return { count: matched.length };
      }
    ),
    deleteMany: vi.fn(async ({ where }: { where: Record<string, any> }) => {
      const remaining = rows.filter((row) => !matchesWhere(row, where));
      const count = rows.length - remaining.length;
      rows.splice(0, rows.length, ...remaining);
      return { count };
    }),
    createMany: vi.fn(async ({ data }: { data: FakeRow[] }) => {
      rows.push(...data.map((row) => ({ ...row })));
      return { count: data.length };
    }),
  });

  const makeRealActivity = (
    queueRows: FakeRow[],
    deliveryRows: FakeRow[],
    sendEmailSync: any
  ) => {
    const queueModel = makeFakeModel(queueRows);
    const deliveryModel = makeFakeModel(deliveryRows);
    const client = {
      notificationDigestQueue: queueModel,
      notificationDigestDelivery: deliveryModel,
    };
    const realDigestService = new NotificationDigestService({
      model: {
        ...client,
        $transaction: vi.fn(
          async (fn: (tx: typeof client) => Promise<unknown>) => fn(client)
        ),
      },
    } as any);
    const preferences = makePreferences({ digestFrequency: 'daily' });
    const realPreferenceService = {
      getPreferences: vi.fn().mockResolvedValue(preferences),
    } as unknown as NotificationPreferenceService;
    const realEmailService = { sendEmailSync } as unknown as EmailService;
    const realActivity = new DigestActivity(
      realDigestService,
      realPreferenceService,
      realEmailService
    );
    return { realActivity, realDigestService, queueModel, deliveryModel };
  };

  const queued = (
    id: string,
    createdAt: Date
  ): FakeRow => ({
    id,
    userId: 'user-1',
    organizationId: 'org-1',
    title: `T${id}`,
    message: `M${id}`,
    html: null,
    category: 'comments',
    createdAt,
    deliveryId: null,
    deliveryEnqueuedAt: null,
    deliveryClaimToken: null,
    deliveryLeaseUntil: null,
  });

  it('keeps ownership across an in-flight send past the original lease deadline', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-01-01T00:00:00Z');
      vi.setSystemTime(start);
      const queueRows: FakeRow[] = [
        queued('q-1', new Date(start.getTime())),
        queued('q-2', new Date(start.getTime() + 1)),
      ];
      const deliveryRows: FakeRow[] = [];

      let resolveSend!: (value: { status: string; logId: string }) => void;
      const inFlightSend = new Promise<{ status: string; logId: string }>((resolve) => {
        resolveSend = resolve;
      });
      let markSendStarted!: () => void;
      const sendStarted = new Promise<void>((resolve) => {
        markSendStarted = resolve;
      });
      const sendEmailSync = vi.fn().mockImplementation(() => {
        markSendStarted();
        return inFlightSend;
      });
      const { realActivity, deliveryModel } = makeRealActivity(
        queueRows,
        deliveryRows,
        sendEmailSync
      );
      const target = {
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily' as const,
      };

      const firstSend = realActivity.sendOneDigest(target);
      await sendStarted;
      expect(sendEmailSync).toHaveBeenCalledTimes(1);
      expect(queueRows).toHaveLength(0);
      expect(deliveryRows).toHaveLength(2);

      // Advance past the original claim deadline while the provider call is
      // still in flight. Heartbeats should have moved the lease forward.
      await vi.advanceTimersByTimeAsync(DIGEST_DELIVERY_CLAIM_LEASE_MS * 1.5);
      expect(
        deliveryRows.every((row) => row.deliveryLeaseUntil!.getTime() > Date.now())
      ).toBe(true);

      const secondResult = await realActivity.sendOneDigest(target);
      expect(secondResult).toEqual({ sent: false });
      expect(sendEmailSync).toHaveBeenCalledTimes(1);

      resolveSend({ status: 'sent', logId: 'log-1' });
      await expect(firstSend).resolves.toEqual({ sent: true });
      expect(sendEmailSync).toHaveBeenCalledTimes(1);
      expect(deliveryRows).toHaveLength(0);
      expect(deliveryModel.updateMany.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('KAN-2485: a v1.7.0 worker cannot see or send a batch claimed by a HEAD worker', async () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const queueRows: FakeRow[] = [queued('q-1', start)];
    const deliveryRows: FakeRow[] = [];
    const legacyProviderSends = vi.fn();

    // Minimal stand-in for the v1.7.0 DigestActivity.sendOneDigest path:
    // getPendingForUser selects every row for the user/organization from
    // NotificationDigestQueue with no claim filter, then sends and deletes by id.
    const runLegacyWorker = async (queueModel: ReturnType<typeof makeFakeModel>) => {
      const legacyPending = await queueModel.findMany({
        where: { userId: 'user-1', organizationId: 'org-1' },
      });
      if (legacyPending.length === 0) return;
      legacyProviderSends(legacyPending);
      await queueModel.deleteMany({
        where: { id: { in: legacyPending.map((row: FakeRow) => row.id) } },
      });
    };

    let resolveSend!: (value: { status: string; logId: string }) => void;
    const inFlightSend = new Promise<{ status: string; logId: string }>((resolve) => {
      resolveSend = resolve;
    });
    let markSendStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      markSendStarted = resolve;
    });
    const sendEmailSync = vi.fn().mockImplementation(() => {
      markSendStarted();
      return inFlightSend;
    });
    const { realActivity, queueModel } = makeRealActivity(
      queueRows,
      deliveryRows,
      sendEmailSync
    );

    const headSend = realActivity.sendOneDigest({
      userId: 'user-1',
      email: 'a@b.com',
      organizationId: 'org-1',
      frequency: 'daily',
    });
    await sendStarted;

    // The batch is now claimed and staged out of NotificationDigestQueue.
    expect(queueRows).toHaveLength(0);
    await runLegacyWorker(queueModel);
    expect(legacyProviderSends).not.toHaveBeenCalled();

    resolveSend({ status: 'sent', logId: 'log-1' });
    await expect(headSend).resolves.toEqual({ sent: true });
    expect(sendEmailSync).toHaveBeenCalledTimes(1);
    expect(legacyProviderSends).not.toHaveBeenCalled();
  });

  it('KAN-2790: a retry of the same event resumes its own active claim and sends the batch', async () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const queueRows: FakeRow[] = [queued('q-1', start)];
    const deliveryRows: FakeRow[] = [];
    const sendEmailSync = vi.fn().mockResolvedValue({ status: 'sent', logId: 'log-1' });
    const { realActivity, realDigestService } = makeRealActivity(
      queueRows,
      deliveryRows,
      sendEmailSync
    );
    const eventId = 'digest:daily:user-1:org-1:2026-01-01';

    // Simulate a process crash between claiming/staging the batch and
    // deleting it: the claim lease is still owned by the dead step's token.
    const crashedClaim = await realDigestService.claimPendingForUser(
      'user-1',
      'org-1',
      eventId
    );
    expect(crashedClaim).toHaveLength(1);
    expect(queueRows).toHaveLength(0);
    expect(deliveryRows).toHaveLength(1);
    expect(sendEmailSync).not.toHaveBeenCalled();

    const result = await realActivity.sendOneDigest(
      {
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      },
      eventId
    );

    expect(result).toEqual({ sent: true });
    expect(sendEmailSync).toHaveBeenCalledTimes(1);
    expect(sendEmailSync).toHaveBeenCalledWith(
      'a@b.com',
      '[Postmill] Daily digest',
      '<p><strong>Tq-1</strong><br/>Mq-1</p>',
      undefined,
      undefined,
      `digest_delivery_${crashedClaim[0].deliveryId}`
    );
    expect(deliveryRows).toHaveLength(0);
  });

  it('KAN-2790: sends rows queued after the staged batch in the same run', async () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const queueRows: FakeRow[] = [queued('q-1', start)];
    const deliveryRows: FakeRow[] = [];
    const sendEmailSync = vi
      .fn()
      .mockImplementation(async (to: string, subject: string, body: string) => {
        if (sendEmailSync.mock.calls.length === 1) {
          queueRows.push(queued('q-2', new Date(start.getTime() + 1)));
        }
        return { status: 'sent', logId: `log-${sendEmailSync.mock.calls.length}` };
      });
    const { realActivity } = makeRealActivity(
      queueRows,
      deliveryRows,
      sendEmailSync
    );

    const result = await realActivity.sendOneDigest(
      {
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      },
      'digest:daily:user-1:org-1:2026-01-01'
    );

    expect(result).toEqual({ sent: true });
    expect(sendEmailSync).toHaveBeenCalledTimes(2);
    expect(sendEmailSync).toHaveBeenNthCalledWith(
      1,
      'a@b.com',
      '[Postmill] Daily digest',
      '<p><strong>Tq-1</strong><br/>Mq-1</p>',
      undefined,
      undefined,
      expect.stringMatching(/^digest_delivery_/)
    );
    expect(sendEmailSync).toHaveBeenNthCalledWith(
      2,
      'a@b.com',
      '[Postmill] Daily digest',
      '<p><strong>Tq-2</strong><br/>Mq-2</p>',
      undefined,
      undefined,
      expect.stringMatching(/^digest_delivery_/)
    );
    expect(queueRows).toHaveLength(0);
    expect(deliveryRows).toHaveLength(0);
  });
});
