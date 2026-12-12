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

  it('KAN-1401: escapes queued title and message markup in the digest HTML', async () => {
    vi.mocked(preferenceService.getPreferencesByDigestFrequency).mockResolvedValue([
      { userId: 'user-1', user: { email: 'a@b.com' } },
    ]);
    vi.mocked(digestService.getOrganizationIdsForUser).mockResolvedValue(['org-1']);
    vi.mocked(digestService.claimPendingForUser).mockResolvedValue([
      pendingRow({
        title: '<img src="https://attacker.example/p">',
        message: '<script>alert(1)</script> & more',
        category: 'channels',
      }),
    ] as any);

    await activity.sendPendingDigests('daily');

    const body = vi.mocked(emailService.sendEmail).mock.calls[0][2] as string;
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
});
