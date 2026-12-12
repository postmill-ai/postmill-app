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

describe('DigestActivity', () => {
  let activity: DigestActivity;
  let digestService: NotificationDigestService;
  let preferenceService: NotificationPreferenceService;
  let emailService: EmailService;

  beforeEach(() => {
    digestService = {
      claimPendingForUser: vi.fn(),
      getOrganizationIdsForUser: vi.fn(),
      markDeliveryEnqueued: vi.fn().mockResolvedValue(undefined),
      deleteByDeliveryId: vi.fn().mockResolvedValue(undefined),
    } as unknown as NotificationDigestService;

    preferenceService = {
      getPreferencesByDigestFrequency: vi.fn(),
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
    expect(emailService.sendEmailSync).toHaveBeenCalledWith(
      'a@b.com',
      '[Postmill] Daily digest',
      '<p><strong>T1</strong><br/>M1</p>',
      undefined,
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
    vi.mocked(digestService.getOrganizationIdsForUser).mockResolvedValue(['org-1']);
    vi.mocked(digestService.claimPendingForUser).mockResolvedValue([
      pendingRow({ html: '<h1>Rich</h1>' }),
    ] as any);

    await activity.sendPendingDigests('weekly');

    expect(digestService.claimPendingForUser).toHaveBeenCalledWith('user-1', 'org-1');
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
      expect(emailService.sendEmailSync).toHaveBeenCalledWith(
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>T2</strong><br/>M2</p>',
        undefined,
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
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
    });

    it('does not send again when a retry only has to finish cleanup', async () => {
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
    });

    it('reuses the same delivery key when delivery failed', async () => {
      vi.mocked(digestService.claimPendingForUser).mockResolvedValue([pendingRow()] as any);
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
      expect(digestService.markDeliveryEnqueued).toHaveBeenCalledWith('delivery-1');
      expect(digestService.deleteByDeliveryId).toHaveBeenCalledWith('delivery-1');
    });

    it('keeps the claimed batch when delivery is skipped', async () => {
      vi.mocked(digestService.claimPendingForUser).mockResolvedValue([
        pendingRow({ id: 'q-3', title: 'T3', message: 'M3' }),
      ] as any);
      vi.mocked(emailService.sendEmailSync).mockResolvedValue(undefined);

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
    });
  });
});
