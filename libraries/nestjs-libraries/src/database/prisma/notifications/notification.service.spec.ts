import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCreateNotification = vi.fn().mockResolvedValue({ id: 'notif-1' });
const mockGetTeam = vi.fn().mockResolvedValue({ users: [] });
const mockGetCommentDigestLastNotifiedAt = vi.fn().mockResolvedValue(null);
const mockSetCommentDigestLastNotifiedAt = vi.fn().mockResolvedValue(undefined);
const defaultPreferenceData = {
  masters: { email: true, push: true, inApp: true },
  categories: {
    announcements: { email: true, push: true, inApp: true },
  },
};
const mockEnsureDefaultsForUsers = vi.fn().mockImplementation((ids: string[]) =>
  Object.fromEntries(ids.map((id) => [id, defaultPreferenceData]))
);
const mockGetDigestFrequencies = vi.fn().mockResolvedValue({});
const mockEnqueueMany = vi.fn().mockResolvedValue(undefined);

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/notifications/notifications.repository',
  () => ({
    NotificationsRepository: class {
      createNotification = mockCreateNotification;
      getMainPageCount = vi.fn();
      getNotificationsPaginated = vi.fn();
      getNotificationsPaginatedForOrg = vi.fn();
      getNotifications = vi.fn();
      markAsRead = vi.fn();
      markAllAsRead = vi.fn();
      deleteNotification = vi.fn();
    },
  })
);

vi.mock('@postmill-ai/nestjs-libraries/services/email.service', () => ({
  EmailService: class {
    sendEmail = vi.fn().mockResolvedValue(undefined);
    hasProvider = vi.fn().mockReturnValue(true);
  },
}));

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.repository',
  () => ({
    OrganizationRepository: class {
      getTeam = mockGetTeam;
      getCommentDigestLastNotifiedAt = mockGetCommentDigestLastNotifiedAt;
      setCommentDigestLastNotifiedAt = mockSetCommentDigestLastNotifiedAt;
    },
  })
);

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-preference.service',
  () => ({
    NotificationPreferenceService: class {
      ensureDefaultsForUsers = mockEnsureDefaultsForUsers;
      getPreferences = vi.fn();
      updatePreferences = vi.fn();
      getDigestFrequencies = mockGetDigestFrequencies;
    },
  })
);

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/notifications/push-notification.service',
  () => ({
    PushNotificationService: class {
      sendPushNotification = vi.fn().mockResolvedValue(undefined);
      hasProvider = vi.fn().mockReturnValue(false);
    },
  })
);

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-digest.service',
  () => ({
    NotificationDigestService: class {
      enqueueMany = mockEnqueueMany;
    },
  })
);

import { NotificationService } from './notification.service';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';
import { getTranslationCatalog } from '@postmill-ai/react/translation/get.translation.catalog';
import { NotificationsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notifications.repository';
import { EmailService } from '@postmill-ai/nestjs-libraries/services/email.service';
import { OrganizationRepository } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.repository';
import { NotificationPreferenceService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-preference.service';
import { PushNotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/push-notification.service';
import { NotificationDigestService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-digest.service';

const mockCommsSendToUsers = vi.fn().mockResolvedValue(undefined);
const commsDelivery = { sendToUsers: mockCommsSendToUsers };

describe('NotificationService', () => {
  let service: NotificationService;
  let emailService: EmailService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockEnsureDefaultsForUsers.mockImplementation((ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, defaultPreferenceData]))
    );

    emailService = new EmailService();
    service = new NotificationService(
      new NotificationsRepository(),
      emailService,
      new OrganizationRepository(),
      new NotificationPreferenceService(),
      new PushNotificationService(),
      new NotificationDigestService(),
      commsDelivery as never
    );
  });

  it('creates a notification row for enabled members', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
    });

    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        type: 'announcements',
        title: 'Subject',
        content: 'Message',
        recipientUserIds: ['user-1'],
      })
    );
  });

  it('addresses the Designer late-export notice to the initiator only', async () => {
    mockGetTeam.mockResolvedValue({
      users: [
        { user: { id: 'user-1', email: 'a@b.com' } },
        { user: { id: 'user-2', email: 'b@b.com' } },
      ],
    });

    await service.notifyDesignerExportCompleted('org-1', 'user-1', 2);

    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        targetUserId: 'user-1',
        recipientUserIds: ['user-1'],
        type: 'media',
        title: 'Designer export finished',
        content:
          '2 exported files finished saving to Files after the export dialog closed.',
        link: '/files',
        metadata: { count: 2, source: 'designer-export' },
      })
    );
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  it('delivers in-app rows only to the targeted, preference-enabled members', async () => {
    mockGetTeam.mockResolvedValue({
      users: [
        { user: { id: 'owner-1', email: 'owner@b.com' }, roleRef: { key: 'owner' } },
        { user: { id: 'member-1', email: 'member@b.com' }, roleRef: { key: 'member' } },
      ],
    });
    mockEnsureDefaultsForUsers.mockResolvedValue({
      'owner-1': defaultPreferenceData,
      'member-1': {
        masters: { email: true, push: true, inApp: false },
        categories: {
          announcements: { email: true, push: true, inApp: false },
        },
      },
    });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
      targetUserIds: ['owner-1', 'member-1'],
    });

    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserIds: ['owner-1'] })
    );
  });

  it('targets the in-app row to one user without fanning out to teammates', async () => {
    mockGetTeam.mockResolvedValue({
      users: [
        { user: { id: 'uploader', email: 'uploader@b.com' } },
        { user: { id: 'teammate', email: 'teammate@b.com' } },
      ],
    });

    await service.notify({
      orgId: 'org-1',
      category: 'media',
      title: 'Files were added to your media library',
      message: 'These uploads were saved to Files: a.png.',
      targetUserIds: ['uploader'],
      inAppTargetUserId: 'uploader',
      channels: { email: false, push: false, inApp: true, comms: false },
    });

    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        targetUserId: 'uploader',
        recipientUserIds: ['uploader'],
        type: 'media',
      })
    );
  });

  it('does not target the shared row to a user filtered out of the fan-out', async () => {
    mockGetTeam.mockResolvedValue({
      users: [
        { user: { id: 'uploader', email: 'uploader@b.com' } },
        { user: { id: 'teammate', email: 'teammate@b.com' } },
      ],
    });

    await service.notify({
      orgId: 'org-1',
      category: 'media',
      title: 'Subject',
      message: 'Message',
      targetUserIds: ['uploader'],
      inAppTargetUserId: 'teammate',
      channels: { email: false, push: false, inApp: true, comms: false },
    });

    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ targetUserId: undefined })
    );
  });

  it('leaves the in-app row org-wide when no target user is given', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
    });

    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ targetUserId: undefined })
    );
  });

  it('sends digest emails immediately when frequency is instant', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    mockGetDigestFrequencies.mockResolvedValue({ 'user-1': 'instant' });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
      digest: true,
    });

    expect(emailService.sendEmail).toHaveBeenCalledWith(
      'a@b.com',
      'Subject',
      'Message',
      'top',
      undefined
    );
    expect(mockEnqueueMany).not.toHaveBeenCalled();
  });

  it('KAN-1401: escapes user-controlled title/message in the immediate email HTML but keeps the subject raw', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'New post on <img src="https://attacker.example/p">',
      message: 'Post <img src="https://attacker.example/p"> & more',
    });

    expect(emailService.sendEmail).toHaveBeenCalledWith(
      'a@b.com',
      'New post on <img src="https://attacker.example/p">',
      'Post &lt;img src=&quot;https://attacker.example/p&quot;&gt; &amp; more',
      'top',
      undefined
    );
  });

  it('KAN-1401: escapes the message when a digest-eligible item is sent immediately', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    mockGetDigestFrequencies.mockResolvedValue({ 'user-1': 'instant' });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Post <img src="https://attacker.example/p">',
      digest: true,
    });

    expect(emailService.sendEmail).toHaveBeenCalledWith(
      'a@b.com',
      'Subject',
      'Post &lt;img src=&quot;https://attacker.example/p&quot;&gt;',
      'top',
      undefined
    );
  });

  it('KAN-1401: uses a caller-built html body verbatim instead of escaping message', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Plain <fallback>',
      html: '<p>Trusted <strong>HTML</strong></p>',
    });

    expect(emailService.sendEmail).toHaveBeenCalledWith(
      'a@b.com',
      'Subject',
      '<p>Trusted <strong>HTML</strong></p>',
      'top',
      undefined
    );
  });

  it('KAN-1401: escapes a user-controlled channel name in a convenience sender email', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    mockGetDigestFrequencies.mockResolvedValue({ 'user-1': 'instant' });

    await service.notifyPostPublished(
      'org-1',
      '<img src="https://attacker.example/p">',
      'https://post.example/1',
      'post-1'
    );

    const [, subject, html] = vi.mocked(emailService.sendEmail).mock.calls[0];
    expect(subject).toBe(
      'Your post has been published on <img src="https://attacker.example/p">'
    );
    expect(html).not.toContain('<img');
    expect(html).toContain(
      '&lt;img src=&quot;https://attacker.example/p&quot;&gt;'
    );
  });

  it('enqueues digest emails when frequency is daily', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    mockGetDigestFrequencies.mockResolvedValue({ 'user-1': 'daily' });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
      digest: true,
    });

    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(mockEnqueueMany).toHaveBeenCalledWith(
      ['user-1'],
      'org-1',
      expect.objectContaining({
        title: 'Subject',
        message: 'Message',
        category: 'announcements',
      })
    );
  });

  it('skips digest emails when frequency is never', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    mockGetDigestFrequencies.mockResolvedValue({ 'user-1': 'never' });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
      digest: true,
    });

    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(mockEnqueueMany).not.toHaveBeenCalled();
  });

  it('does not email a member whose category preference is off', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    mockEnsureDefaultsForUsers.mockResolvedValue({
      'user-1': {
        masters: { email: true, push: true, inApp: true },
        categories: {
          announcements: { email: false, push: true, inApp: true },
        },
      },
    });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
    });

    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  it('notifyAnalyticsAnomaly fires an analytics-category, digest notification with a deep link', async () => {
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

    await service.notifyAnalyticsAnomaly({
      orgId: 'org-1',
      integrationName: 'Instagram',
      // R4.5: human display label vs canonical key — the link must use the key.
      metric: 'Unique Impressions',
      metricKey: 'unique_impressions',
      direction: 'spike',
      value: 5000,
      baseline: 1200,
      deviation: 3.2,
      integrationId: 'int-1',
      topPostTitle: 'Best post ever',
    });

    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        category: 'analytics',
        digest: true,
        // R4.5: the deep link carries the URI-encoded metric KEY, not the label
        // ("Unique Impressions" would be an invalid, un-matchable query string).
        link: '/analytics?tab=insights&section=alerts&integrations=int-1&metric=unique_impressions',
        channels: { email: true, push: false, inApp: true },
        metadata: {
          integrationId: 'int-1',
          metric: 'Unique Impressions',
          direction: 'spike',
          deviation: 3.2,
        },
      })
    );

    const payload = notifySpy.mock.calls[0][0];
    expect(payload.title).toContain('Spike');
    expect(payload.title).toContain('Unique Impressions');
    expect(payload.message).toContain('vs a 28-day average of 1,200');
    expect(payload.message).toContain('Best post ever');
  });

  it.each([
    {
      comparator: 'gte',
      direction: 'up',
      anomalyDirection: 'spike' as const,
      expected: 'Your alert rule fired: Followers on Instagram is at or above 1,000. Actual value: 1,200.',
    },
    {
      comparator: 'lte',
      direction: 'down',
      anomalyDirection: 'drop' as const,
      expected: 'Your alert rule fired: Followers on Instagram is at or below 1,000. Actual value: 800.',
    },
  ])('describes a fired $comparator rule with its threshold and actual value', async (fixture) => {
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
    await service.notifyAnalyticsAnomaly({
      orgId: 'org-1',
      integrationName: 'Instagram',
      metric: 'Followers',
      metricKey: 'followers',
      direction: fixture.anomalyDirection,
      value: 0,
      baseline: 0,
      deviation: 0,
      integrationId: 'int-1',
      rule: {
        comparator: fixture.comparator,
        threshold: 1000,
        direction: fixture.direction,
        value: fixture.comparator === 'gte' ? 1200 : 800,
        baseline: 1000,
        deviation: 0,
      },
    });

    const payload = notifySpy.mock.calls[0][0];
    expect(payload.title).toBe('Alert rule: Followers on Instagram');
    expect(payload.message).toBe(fixture.expected);
    expect(payload.message).not.toContain('28-day average');
  });

  it.each([
    {
      comparator: 'gte',
      anomalyDirection: 'spike' as const,
      value: 1000,
      expected: 'Your alert rule fired: Followers on Instagram is at or above 1,000. Actual value: 1,000.',
    },
    {
      comparator: 'lte',
      anomalyDirection: 'drop' as const,
      value: 1000,
      expected: 'Your alert rule fired: Followers on Instagram is at or below 1,000. Actual value: 1,000.',
    },
  ])('describes a fired $comparator rule when the value equals the threshold', async (fixture) => {
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
    await service.notifyAnalyticsAnomaly({
      orgId: 'org-1',
      integrationName: 'Instagram',
      metric: 'Followers',
      metricKey: 'followers',
      direction: fixture.anomalyDirection,
      value: 0,
      baseline: 0,
      deviation: 0,
      integrationId: 'int-1',
      rule: {
        comparator: fixture.comparator,
        threshold: 1000,
        direction: 'up',
        value: fixture.value,
        baseline: 1000,
        deviation: 0,
      },
    });

    const payload = notifySpy.mock.calls[0][0];
    expect(payload.title).toBe('Alert rule: Followers on Instagram');
    expect(payload.message).toBe(fixture.expected);
  });

  it.each([
    {
      direction: 'up',
      anomalyDirection: 'spike' as const,
      deviation: 0.25,
      value: 1250,
      expected: 'Your alert rule fired: Likes on Instagram goes up by 20%. Actual change: +25% week-over-week (latest 7 days: 1,250, prior 7 days: 1,000).',
    },
    {
      direction: 'down',
      anomalyDirection: 'drop' as const,
      deviation: -0.3,
      value: 700,
      expected: 'Your alert rule fired: Likes on Instagram goes down by 20%. Actual change: -30% week-over-week (latest 7 days: 700, prior 7 days: 1,000).',
    },
  ])('describes a fired change_pct $direction rule with its actual change', async (fixture) => {
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
    await service.notifyAnalyticsAnomaly({
      orgId: 'org-1',
      integrationName: 'Instagram',
      metric: 'Likes',
      metricKey: 'likes',
      direction: fixture.anomalyDirection,
      value: 0,
      baseline: 0,
      deviation: 0,
      integrationId: 'int-1',
      rule: {
        comparator: 'change_pct',
        threshold: 20,
        direction: fixture.direction,
        value: fixture.value,
        baseline: 1000,
        deviation: fixture.deviation,
      },
    });

    const payload = notifySpy.mock.calls[0][0];
    expect(payload.message).toBe(fixture.expected);
    expect(payload.message).not.toContain('28-day average');
  });

  it('notifyWeeklyAnalyticsSummary fires an analytics-category, non-digest notification deep-linking to /analytics', async () => {
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

    await service.notifyWeeklyAnalyticsSummary({
      orgId: 'org-1',
      metrics: [
        { label: 'Impressions', thisWeek: 1234, changePct: 12 },
        { label: 'Likes', thisWeek: 456, changePct: -3 },
      ],
      topPostTitle: 'Best post ever',
      bestChannelName: 'Instagram',
      anomalyRecap: '1 analytics alert flagged this week',
    });

    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        category: 'analytics',
        digest: false,
        link: '/analytics',
        channels: { email: true, push: false, inApp: true },
      })
    );

    const payload = notifySpy.mock.calls[0][0];
    expect(payload.title).toBe('Your week in numbers');
    expect(payload.message).toContain('Impressions 1,234 (+12%)');
    expect(payload.message).toContain('Likes 456 (-3%)');
    expect(payload.message).toContain('Best channel: Instagram');
    expect(payload.message).toContain('Top post: "Best post ever"');
    expect(payload.message).toContain('1 analytics alert flagged this week');
  });

  it('renders percent metrics with a % value and a point-difference change', async () => {
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

    await service.notifyWeeklyAnalyticsSummary({
      orgId: 'org-1',
      metrics: [
        {
          label: 'Average View Percentage',
          thisWeek: 60,
          changePct: 10,
          format: 'percent',
        },
        {
          label: 'Upvote Ratio',
          thisWeek: 50,
          changePct: -5,
          format: 'percent',
        },
      ],
    });

    const payload = notifySpy.mock.calls[0][0];
    // Point difference (50% → 60%), not the relative change (+20%).
    expect(payload.message).toContain('Average View Percentage 60% (+10 pp)');
    expect(payload.message).toContain('Upvote Ratio 50% (-5 pp)');
    expect(payload.metadata).toMatchObject({
      metrics: [
        {
          label: 'Average View Percentage',
          value: 60,
          format: 'percent',
          changePct: 10,
        },
        {
          label: 'Upvote Ratio',
          value: 50,
          format: 'percent',
          changePct: -5,
        },
      ],
    });
  });

  describe('notifyPostPublished', () => {
    it('includes the release URL and link when the platform URL is known', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyPostPublished(
        'org-1',
        'Reddit',
        'https://www.reddit.com/r/test/comments/abc123/post/',
        'post-1'
      );

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          category: 'post_published',
          title: 'Your post has been published on Reddit',
          message:
            'Your post has been published on Reddit at https://www.reddit.com/r/test/comments/abc123/post/',
          link: 'https://www.reddit.com/r/test/comments/abc123/post/',
          digest: true,
        })
      );
    });

    it('omits the "at …" text and link when releaseURL is empty', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyPostPublished('org-1', 'Reddit', '', 'post-1');

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          category: 'post_published',
          title: 'Your post has been published on Reddit',
          message: 'Your post has been published on Reddit',
          link: undefined,
          digest: true,
        })
      );
      const payload = notifySpy.mock.calls[0][0];
      expect(payload.message).not.toMatch(/at\s*$/);
    });

    it('treats a whitespace-only releaseURL as empty', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyPostPublished('org-1', 'Reddit', '   ', 'post-1');

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Your post has been published on Reddit',
          link: undefined,
        })
      );
    });
  });

  it('NOTIF-01: escapes user strings in comment digest email HTML', async () => {
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

    await service.notifyCommentDigest('org-1', 10, [
      {
        id: 'post-1',
        content: '<script>alert(1)</script>',
        integration: { name: '<b>Evil Platform</b>' },
        socialComments: [{ id: 'c1' }],
      },
    ]);

    expect(notifySpy).toHaveBeenCalled();
    const html = notifySpy.mock.calls[0][0].html as string;
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;b&gt;Evil Platform&lt;/b&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
  });

  it('records the comment digest high-water mark only after dispatch', async () => {
    const notifiedAt = new Date('2026-01-01T00:00:00.000Z');
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

    await service.notifyCommentDigest('org-1', 6, [{
      id: 'post-1',
      socialComments: Array.from({ length: 5 }, (_, index) => ({ id: `comment-${index}` })),
      _count: { socialComments: 6 },
    }], notifiedAt);

    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy.mock.calls[0][0].html).toContain('6 new comments');
    expect(mockSetCommentDigestLastNotifiedAt).toHaveBeenCalledWith('org-1', notifiedAt);

    mockSetCommentDigestLastNotifiedAt.mockClear();
    await service.notifyCommentDigest('org-1', 5, [], notifiedAt);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(mockSetCommentDigestLastNotifiedAt).not.toHaveBeenCalled();
  });

  it('does not advance the high-water mark when notification delivery fails', async () => {
    const notifiedAt = new Date('2026-01-01T00:00:00.000Z');
    vi.spyOn(service, 'notify').mockRejectedValue(new Error('delivery failed'));

    await expect(service.notifyCommentDigest('org-1', 6, [], notifiedAt)).rejects.toThrow('delivery failed');
    expect(mockSetCommentDigestLastNotifiedAt).not.toHaveBeenCalled();
  });

  it('NOTIF-06: skips inactive users and disabled org memberships', async () => {
    mockGetTeam.mockResolvedValue({
      users: [
        { user: { id: 'active-user', email: 'active@b.com' } },
        { disabled: true, user: { id: 'disabled-member', email: 'disabled@b.com' } },
        { user: { id: 'inactive-user', email: 'inactive@b.com', activated: false } },
      ],
    });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
    });

    expect(mockEnsureDefaultsForUsers).toHaveBeenCalledWith(['active-user']);
    expect(emailService.sendEmail).toHaveBeenCalledWith(
      'active@b.com',
      'Subject',
      'Message',
      'top',
      undefined
    );
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('NOTIF-10: batches preference lookup for all active members in one query', async () => {
    const users = Array.from({ length: 20 }, (_, i) => ({
      user: { id: `user-${i}`, email: `user-${i}@b.com` },
    }));
    mockGetTeam.mockResolvedValue({ users });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
    });

    expect(mockEnsureDefaultsForUsers).toHaveBeenCalledTimes(1);
    expect(mockEnsureDefaultsForUsers).toHaveBeenCalledWith(
      users.map((u) => u.user.id)
    );
  });

  it('NOTIF-12: skips creating the in-app notification row when inApp is disabled', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    mockEnsureDefaultsForUsers.mockResolvedValue({
      'user-1': {
        masters: { email: true, push: true, inApp: true },
        categories: {
          announcements: { email: true, push: true, inApp: false },
        },
      },
    });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
    });

    expect(mockCreateNotification).not.toHaveBeenCalled();
  });

  describe('notifyPostPublished', () => {
    it('links the first of several destinations and lists every URL', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyPostPublished(
        'org-1',
        'Reddit',
        'https://www.reddit.com/r/a/comments/1/post/,https://www.reddit.com/r/b/comments/2/post/',
        'post-1'
      );

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message:
            'Your post has been published on Reddit at https://www.reddit.com/r/a/comments/1/post/, https://www.reddit.com/r/b/comments/2/post/',
          link: 'https://www.reddit.com/r/a/comments/1/post/',
          metadata: expect.objectContaining({
            releaseURLs: [
              'https://www.reddit.com/r/a/comments/1/post/',
              'https://www.reddit.com/r/b/comments/2/post/',
            ],
          }),
        })
      );
    });

    it('omits the link and the "at …" text when no valid URL is stored', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyPostPublished('org-1', 'Reddit', '', 'post-1');

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Your post has been published on Reddit',
          link: undefined,
        })
      );
    });
  });

  describe('notifySubscriptionCancellation', () => {
    it('targets each active owner separately with localized transactional email', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
      process.env.FRONTEND_URL = 'https://app.test';
      mockGetTeam.mockResolvedValue({
        users: [
          { user: { id: 'owner-en', email: 'one@b.com', profile: { preferredLanguage: 'en', timezone: 'UTC' } }, roleRef: { key: 'owner', isSystem: true } },
          { user: { id: 'owner-de', email: 'two@b.com', profile: { preferredLanguage: 'de', timezone: 'Europe/Berlin' } }, roleRef: { key: 'owner', isSystem: true } },
          { disabled: true, user: { id: 'owner-off', email: 'off@b.com' }, roleRef: { key: 'owner', isSystem: true } },
          { user: { id: 'admin', email: 'admin@b.com' }, roleRef: { key: 'admin' } },
        ],
      });

      await service.notifySubscriptionCancellation('org-1', 'TEAM', new Date('2031-01-15T12:00:00Z'));

      expect(notifySpy).toHaveBeenCalledTimes(2);
      const english = notifySpy.mock.calls.find(([options]) => options.targetUserIds?.[0] === 'owner-en')?.[0];
      const german = notifySpy.mock.calls.find(([options]) => options.targetUserIds?.[0] === 'owner-de')?.[0];
      expect(english).toEqual(expect.objectContaining({
        category: 'budget', override: true,
        channels: { email: true, push: false, inApp: false, comms: false },
      }));
      expect(english?.title).toContain('TEAM');
      expect(english?.message).toContain('January 15, 2031');
      expect(english?.message).toContain('cancellationFeedback=1');
      expect(english?.html).toContain('<p>');
      expect(english?.html).not.toContain('&lt;p&gt;');
      expect((await getTranslationCatalog('de')).cancellation_email_subject).toContain('gekündigt');
      expect(german?.title).toContain('gekündigt');
      expect(german?.message).toContain('15. Januar 2031');
    });
  });

  describe('getTranslationCatalog', () => {
    it('loads a non-empty catalog for every supported language', async () => {
      await Promise.all(
        SUPPORTED_LANGUAGES.map(async (language) => {
          const catalog = await getTranslationCatalog(language);
          expect(catalog.cancellation_email_subject.length).toBeGreaterThan(0);
        })
      );
    });

    it('keeps the cancellation email strings localized', async () => {
      expect((await getTranslationCatalog('en')).cancellation_email_subject).toContain(
        'cancelled'
      );
      expect((await getTranslationCatalog('de')).cancellation_email_subject).toContain(
        'gekündigt'
      );
    });
  });

  describe('notifyMediaProviderQuota', () => {
    it('targets all active owners with a fixed settings link and preference-gated channels', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
      mockGetTeam.mockResolvedValue({
        users: [
          { user: { id: 'owner-1', email: 'one@b.com' }, roleRef: { key: 'owner', isSystem: true } },
          { user: { id: 'owner-2', email: 'two@b.com' }, roleRef: { key: 'owner', isSystem: true } },
          { disabled: true, user: { id: 'owner-off', email: 'off@b.com' }, roleRef: { key: 'owner', isSystem: true } },
          { user: { id: 'inactive', email: 'inactive@b.com', activated: false }, roleRef: { key: 'owner', isSystem: true } },
          { user: { id: 'admin', email: 'admin@b.com' }, roleRef: { key: 'admin' } },
        ],
      });

      await service.notifyMediaProviderQuota('org-1', 'replicate');

      expect(notifySpy).toHaveBeenCalledWith(expect.objectContaining({
        orgId: 'org-1',
        category: 'media',
        link: '/settings/content/ai-media',
        targetUserIds: ['owner-1', 'owner-2'],
        channels: { email: true, push: false, inApp: true, comms: false },
      }));
      expect(notifySpy.mock.calls[0][0].override).toBeUndefined();
      expect(notifySpy.mock.calls[0][0].message).toContain('replicate');
    });

    it('does not call notify when the organization has no active owners', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
      mockGetTeam.mockResolvedValue({
        users: [{ user: { id: 'admin', email: 'admin@b.com' }, roleRef: { key: 'admin' } }],
      });

      await service.notifyMediaProviderQuota('org-1', 'fal');
      expect(notifySpy).not.toHaveBeenCalled();
    });
  });

  describe('notifyMediaSaved', () => {
    it('records one durable in-app media notice for the uploader and escapes names', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaSaved({
        orgId: 'org-1',
        userId: 'user-1',
        files: [
          'a.png',
          '<img src=x onerror=alert(1)>.png',
          'https://evil.example/x.png',
          'd.png',
        ],
        total: 6,
      });

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          category: 'media',
          title: 'Files were added to your media library',
          link: '/files',
          targetUserIds: ['user-1'],
          inAppTargetUserId: 'user-1',
          channels: { email: false, push: false, inApp: true, comms: false },
          metadata: expect.objectContaining({
            source: 'save-media',
            outcome: 'saved',
            total: 6,
          }),
        })
      );
      const message = notifySpy.mock.calls[0][0].message;
      expect(message).toContain(
        'a.png, &lt;img src=x onerror=alert(1)&gt;.png, https&#58;//evil.example/x.png +3'
      );
      expect(message).not.toContain('<img');
    });

    it('does nothing when the client reports no files', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaSaved({
        orgId: 'org-1',
        userId: 'user-1',
        files: [],
      });

      expect(notifySpy).not.toHaveBeenCalled();
    });
  });

  describe('notifyGeneratedImageSaved', () => {
    it('targets the requester with an in-app-only deep link to the saved file', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyGeneratedImageSaved('org-1', 'user-1', {
        id: 'file 1',
        name: 'generated-123.png',
      });

      expect(notifySpy).toHaveBeenCalledWith(expect.objectContaining({
        orgId: 'org-1',
        category: 'media',
        link: '/files?fileId=file%201',
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        metadata: { fileId: 'file 1', name: 'generated-123.png', source: 'generated-image' },
        channels: { email: false, push: false, inApp: true, comms: false },
      }));
      expect(notifySpy.mock.calls[0][0].message).toContain('generated-123.png');
    });
  });

  describe('broadcast', () => {
    it('A-06: sends to all members when no filters are provided', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
      mockGetTeam.mockResolvedValue({
        users: [
          { user: { id: 'user-1', email: 'a@b.com' }, roleRef: { key: 'admin' } },
          { user: { id: 'user-2', email: 'b@b.com' }, roleRef: { key: 'member' } },
        ],
      });

      const result = await service.broadcast('org-1', {
        title: 'Subject',
        message: 'Message',
      });

      expect(result).toEqual({ success: true, sentTo: 2 });
      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          category: 'announcements',
          title: 'Subject',
          message: 'Message',
          override: true,
          channels: { email: true, push: false, inApp: true },
          targetUserIds: ['user-1', 'user-2'],
        })
      );
    });

    it('A-06: filters recipients by targetUserIds', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
      mockGetTeam.mockResolvedValue({
        users: [
          { user: { id: 'user-1', email: 'a@b.com' }, roleRef: { key: 'admin' } },
          { user: { id: 'user-2', email: 'b@b.com' }, roleRef: { key: 'member' } },
        ],
      });

      const result = await service.broadcast('org-1', {
        title: 'Subject',
        message: 'Message',
        targetUserIds: ['user-2'],
      });

      expect(result.sentTo).toBe(1);
      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          targetUserIds: ['user-2'],
        })
      );
    });

    it('A-06: filters recipients by targetRoles', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
      mockGetTeam.mockResolvedValue({
        users: [
          { user: { id: 'user-1', email: 'a@b.com' }, roleRef: { key: 'admin' } },
          { user: { id: 'user-2', email: 'b@b.com' }, roleRef: { key: 'member' } },
        ],
      });

      const result = await service.broadcast('org-1', {
        title: 'Subject',
        message: 'Message',
        targetRoles: ['member'],
      });

      expect(result.sentTo).toBe(1);
      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          targetUserIds: ['user-2'],
        })
      );
    });

    it('A-06: intersects targetUserIds and targetRoles', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
      mockGetTeam.mockResolvedValue({
        users: [
          { user: { id: 'user-1', email: 'a@b.com' }, roleRef: { key: 'admin' } },
          { user: { id: 'user-2', email: 'b@b.com' }, roleRef: { key: 'member' } },
          { user: { id: 'user-3', email: 'c@b.com' }, roleRef: { key: 'member' } },
        ],
      });

      const result = await service.broadcast('org-1', {
        title: 'Subject',
        message: 'Message',
        targetUserIds: ['user-1', 'user-2'],
        targetRoles: ['member'],
      });

      expect(result.sentTo).toBe(1);
      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          targetUserIds: ['user-2'],
        })
      );
    });

    it('A-06: forwards the chosen broadcast type as notification metadata', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
      mockGetTeam.mockResolvedValue({
        users: [{ user: { id: 'user-1', email: 'a@b.com' }, roleRef: { key: 'admin' } }],
      });

      await service.broadcast('org-1', {
        title: 'Subject',
        message: 'Message',
        type: 'warning',
      });

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: { broadcastType: 'warning' } })
      );
    });

    it('A-06: leaves metadata unset when no broadcast type is supplied', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
      mockGetTeam.mockResolvedValue({
        users: [{ user: { id: 'user-1', email: 'a@b.com' }, roleRef: { key: 'admin' } }],
      });

      await service.broadcast('org-1', { title: 'Subject', message: 'Message' });

      expect(notifySpy.mock.calls[0][0].metadata).toBeUndefined();
    });
  });

  describe('comms delivery bucket', () => {
    it('fans out to the comms delivery service for active members', async () => {
      mockGetTeam.mockResolvedValue({
        users: [
          { user: { id: 'user-1', email: 'a@b.com' } },
          { user: { id: 'user-2', email: 'b@b.com' } },
        ],
      });

      await service.notify({
        orgId: 'org-1',
        category: 'post_failed',
        title: 'T',
        message: 'M',
        link: '/x',
      });

      expect(mockCommsSendToUsers).toHaveBeenCalledWith(
        'org-1',
        ['user-1', 'user-2'],
        'post_failed',
        { title: 'T', message: 'M', link: '/x' },
        false
      );
    });

    it('respects targetUserIds and channels.comms=false', async () => {
      mockGetTeam.mockResolvedValue({
        users: [
          { user: { id: 'user-1', email: 'a@b.com' } },
          { user: { id: 'user-2', email: 'b@b.com' } },
        ],
      });

      await service.notify({
        orgId: 'org-1',
        category: 'post_failed',
        title: 'T',
        message: 'M',
        targetUserIds: ['user-2'],
      });
      expect(mockCommsSendToUsers).toHaveBeenCalledWith(
        'org-1',
        ['user-2'],
        'post_failed',
        expect.anything(),
        false
      );

      mockCommsSendToUsers.mockClear();
      await service.notify({
        orgId: 'org-1',
        category: 'post_failed',
        title: 'T',
        message: 'M',
        channels: { comms: false },
      });
      expect(mockCommsSendToUsers).not.toHaveBeenCalled();
    });

    it('passes override through so broadcasts bypass link checkboxes', async () => {
      mockGetTeam.mockResolvedValue({
        users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
      });

      await service.notify({
        orgId: 'org-1',
        category: 'announcements',
        title: 'T',
        message: 'M',
        override: true,
      });

      expect(mockCommsSendToUsers).toHaveBeenCalledWith(
        'org-1',
        ['user-1'],
        'announcements',
        expect.anything(),
        true
      );
    });
  });
});
