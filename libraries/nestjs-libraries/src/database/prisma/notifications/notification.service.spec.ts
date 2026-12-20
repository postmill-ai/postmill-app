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
const mockGetOrganizationIdsForUser = vi.fn().mockResolvedValue([]);
const mockClaimPendingForUser = vi.fn().mockResolvedValue([]);
const mockMarkDeliveryEnqueued = vi.fn().mockResolvedValue(undefined);
const mockDeleteByDeliveryId = vi.fn().mockResolvedValue(undefined);
const mockReleaseDeliveryClaim = vi.fn().mockResolvedValue(undefined);
const mockWithDeliveryClaimLease = vi.fn(
  async (_deliveryId: string, _claimToken: string, send: () => Promise<unknown>) =>
    send()
);
const mockDeleteForUserAcrossOrganizations = vi.fn().mockResolvedValue(undefined);
const mockGetUserEmail = vi.fn().mockResolvedValue('a@b.com');
const mockGetPreferences = vi.fn();
const mockUpdatePreferences = vi.fn();
const mockRestoreDigestFrequency = vi.fn().mockResolvedValue(undefined);
const mockTransactionClient = {
  notificationPreference: {},
  notificationDigestQueue: {},
  notificationDigestDelivery: {},
} as any;
const mockWithUserLocks = vi.fn(
  async (_userIds: string[], fn: (client: any) => Promise<void>) =>
    fn(mockTransactionClient)
);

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
    sendEmailSync = vi.fn().mockResolvedValue({ status: 'sent', logId: 'log-1' });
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
      getPreferences = mockGetPreferences;
      updatePreferences = mockUpdatePreferences;
      getUserEmail = mockGetUserEmail;
      getDigestFrequencies = mockGetDigestFrequencies;
      withUserLocks = mockWithUserLocks;
      restoreDigestFrequency = mockRestoreDigestFrequency;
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
    formatDigestBody: (items: Array<{ title: string; message: string; html?: string | null }>) =>
      items
        .map((item) => item.html || `<p><strong>${item.title}</strong><br/>${item.message}</p>`)
        .join(''),
    NotificationDigestService: class {
      enqueueMany = mockEnqueueMany;
      getOrganizationIdsForUser = mockGetOrganizationIdsForUser;
      claimPendingForUser = mockClaimPendingForUser;
      markDeliveryEnqueued = mockMarkDeliveryEnqueued;
      deleteByDeliveryId = mockDeleteByDeliveryId;
      releaseDeliveryClaim = mockReleaseDeliveryClaim;
      withDeliveryClaimLease = mockWithDeliveryClaimLease;
      deleteForUserAcrossOrganizations = mockDeleteForUserAcrossOrganizations;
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
    mockGetOrganizationIdsForUser.mockResolvedValue([]);
    mockClaimPendingForUser.mockReset();
    mockClaimPendingForUser.mockResolvedValue([]);
    mockGetUserEmail.mockResolvedValue('a@b.com');
    mockGetPreferences.mockResolvedValue({
      ...defaultPreferenceData,
      digestFrequency: 'daily',
    });
    mockRestoreDigestFrequency.mockResolvedValue(undefined);
    mockUpdatePreferences.mockImplementation(
      async (
        userId: string,
        body: any,
        hooks?: {
          beforePersist?: (current: any, client: any) => Promise<void>;
          afterCommit?: (current: any, saved: any) => Promise<void>;
        }
      ) => {
        const current = await mockGetPreferences(userId);
        if (hooks?.beforePersist) {
          await hooks.beforePersist(current, mockTransactionClient);
        }
        // Mirror NotificationPreferenceService's patch merge so afterCommit
        // receives the true post-save opt-outs, not the pre-save snapshot.
        const categories = { ...current.categories };
        for (const [cat, incoming] of Object.entries(
          body.categories ?? {}
        )) {
          categories[cat] = {
            ...(categories[cat] ?? {}),
            ...(incoming as Record<string, boolean>),
          };
        }
        const saved = {
          ...current,
          masters: body.masters
            ? { ...current.masters, ...body.masters }
            : current.masters,
          categories,
          digestFrequency: body.digestFrequency ?? current.digestFrequency,
        };
        if (hooks?.afterCommit) await hooks.afterCommit(current, saved);
        return saved;
      }
    );
    mockWithUserLocks.mockImplementation(
      async (_userIds: string[], fn: (client: any) => Promise<void>) =>
        fn(mockTransactionClient)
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

  it('records an upload completion as a targeted in-app-only notice naming the folder', async () => {
    mockGetTeam.mockResolvedValue({
      users: [
        { user: { id: 'user-1', email: 'a@b.com' } },
        { user: { id: 'user-2', email: 'b@b.com' } },
      ],
    });

    await service.notifyUploadComplete({
      orgId: 'org-1',
      userId: 'user-1',
      folderName: 'Brand assets',
      link: '/files/Brand%20assets',
      fileCount: 3,
    });

    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        type: 'media',
        title: 'Upload complete',
        content: '3 files uploaded to "Brand assets"',
        link: '/files/Brand%20assets',
        targetUserId: 'user-1',
        metadata: { folderName: 'Brand assets', fileCount: 3 },
      })
    );
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  it('escapes a folder name before it becomes notification markup', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });

    await service.notifyUploadComplete({
      orgId: 'org-1',
      userId: 'user-1',
      folderName: '<b>Brand</b> & Co',
      link: '/files/%3Cb%3EBrand%3C%2Fb%3E%20%26%20Co',
      fileCount: 2,
    });

    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        content: '2 files uploaded to "&lt;b&gt;Brand&lt;/b&gt; &amp; Co"',
      })
    );
  });

  it('uses singular copy for a one-file upload at the library root', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });

    await service.notifyUploadComplete({
      orgId: 'org-1',
      userId: 'user-1',
      folderName: null,
      link: '/files',
      fileCount: 1,
    });

    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        content: '1 file uploaded to "All Files"',
        link: '/files',
      })
    );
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

  it('addresses generated picture notices to the requesting user with a Files deep link', async () => {
    mockGetTeam.mockResolvedValue({
      users: [
        { user: { id: 'user-1', email: 'a@b.com' } },
        { user: { id: 'user-2', email: 'b@b.com' } },
      ],
    });

    await service.notifyGeneratedPicturesSaved('org-1', 'user-1', [
      { id: 'file-1', name: 'one.png' },
      { id: 'file-2', name: 'two.png' },
    ]);

    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        targetUserId: 'user-1',
        type: 'media',
        title: 'Generated pictures ready',
        content: '2 generated pictures for your post were saved to Files.',
        link: '/files?highlight=file-1',
        metadata: { fileIds: ['file-1', 'file-2'], operation: 'generator' },
      })
    );
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  it('names a single generated picture and skips the notice for an empty list', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });

    await service.notifyGeneratedPicturesSaved('org-1', 'user-1', [
      { id: 'file-1', name: 'one.png' },
    ]);

    expect(mockCreateNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({
        targetUserId: 'user-1',
        title: 'Generated picture ready',
        content: 'Your generated picture "one.png" was saved to Files.',
        link: '/files?highlight=file-1',
      })
    );

    mockCreateNotification.mockClear();
    await service.notifyGeneratedPicturesSaved('org-1', 'user-1', []);
    expect(mockCreateNotification).not.toHaveBeenCalled();
  });

  it('reports inApp false and stores no row when the category in-app toggle is off', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    mockEnsureDefaultsForUsers.mockResolvedValue({
      'user-1': {
        masters: { email: true, push: true, inApp: true },
        // `agent` ships default-off in DEFAULT_CATEGORY_TOGGLES.
        categories: { agent: { email: false, push: false, inApp: false } },
      },
    });

    const result = await service.notify({
      orgId: 'org-1',
      category: 'agent',
      title: 'Subject',
      message: 'Message',
      channels: { inApp: true, email: false, push: false, comms: false },
    });

    expect(result).toEqual({ inApp: false });
    expect(mockCreateNotification).not.toHaveBeenCalled();
  });

  it('override forces the in-app row even when the category is default-off', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    mockEnsureDefaultsForUsers.mockResolvedValue({
      'user-1': {
        masters: { email: true, push: true, inApp: true },
        categories: { agent: { email: false, push: false, inApp: false } },
      },
    });

    const result = await service.notify({
      orgId: 'org-1',
      category: 'agent',
      title: 'Subject',
      message: 'Message',
      targetUserIds: ['user-1'],
      inAppTargetUserId: 'user-1',
      override: true,
      channels: { inApp: true, email: false, push: false, comms: false },
    });

    expect(result).toEqual({ inApp: true });
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        type: 'agent',
        targetUserId: 'user-1',
      })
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
      }),
      mockTransactionClient
    );
  });

  it('KAN-2791: does not enqueue digest rows for placeholder login addresses', async () => {
    mockGetTeam.mockResolvedValue({
      users: [
        { user: { id: 'user-1', email: 'a@b.com' } },
        { user: { id: 'user-2', email: 'wallet_abc' } },
        { user: { id: 'user-3', email: 'farcaster_1' } },
        { user: { id: 'user-4', email: 'fb_1@facebook.login.postmill.local' } },
      ],
    });
    mockGetDigestFrequencies.mockResolvedValue({
      'user-1': 'daily',
      'user-2': 'daily',
      'user-3': 'daily',
      'user-4': 'daily',
    });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
      digest: true,
    });

    expect(mockWithUserLocks).toHaveBeenCalledWith(
      ['user-1'],
      expect.any(Function)
    );
    expect(mockGetDigestFrequencies).toHaveBeenCalledWith(
      ['user-1'],
      mockTransactionClient
    );
    expect(mockEnqueueMany).toHaveBeenCalledWith(
      ['user-1'],
      'org-1',
      expect.any(Object),
      mockTransactionClient
    );
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  it('KAN-2791: skips email for placeholder login addresses but keeps in-app delivery', async () => {
    mockGetTeam.mockResolvedValue({
      users: [
        { user: { id: 'user-1', email: 'a@b.com' } },
        { user: { id: 'user-2', email: 'wallet_abc' } },
      ],
    });

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
      channels: { email: true, push: false, inApp: true, comms: false },
    });

    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    expect(emailService.sendEmail).toHaveBeenCalledWith(
      'a@b.com',
      'Subject',
      'Message',
      'top',
      undefined
    );
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserIds: ['user-1', 'user-2'] })
    );
  });

  it('KAN-2791: does not enqueue or send digest emails without an email provider', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    vi.mocked(emailService.hasProvider).mockReturnValue(false);

    await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
      digest: true,
    });

    expect(mockWithUserLocks).not.toHaveBeenCalled();
    expect(mockGetDigestFrequencies).not.toHaveBeenCalled();
    expect(mockEnqueueMany).not.toHaveBeenCalled();
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  it('reads digest frequencies and enqueues inside the per-user lock', async () => {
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

    expect(mockWithUserLocks).toHaveBeenCalledWith(
      ['user-1'],
      expect.any(Function)
    );
    // The lock must wrap both the frequency read and the queue insert, and
    // both must use the transaction client that holds it rather than a second
    // pooled connection.
    expect(mockGetDigestFrequencies).toHaveBeenCalledWith(
      ['user-1'],
      mockTransactionClient
    );
    expect(mockEnqueueMany).toHaveBeenCalledWith(
      ['user-1'],
      'org-1',
      expect.any(Object),
      mockTransactionClient
    );
    expect(
      mockWithUserLocks.mock.invocationCallOrder[0]
    ).toBeLessThan(mockGetDigestFrequencies.mock.invocationCallOrder[0]);
    expect(
      mockWithUserLocks.mock.invocationCallOrder[0]
    ).toBeLessThan(mockEnqueueMany.mock.invocationCallOrder[0]);
  });

  it('KAN-2792: a throwing digest email route leaves exactly one in-app row and notify resolves', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    mockGetDigestFrequencies.mockResolvedValue({ 'user-1': 'daily' });
    mockWithUserLocks.mockRejectedValueOnce(
      new Error('advisory lock transaction timeout')
    );

    const result = await service.notify({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Subject',
      message: 'Message',
      digest: true,
    });

    expect(result).toEqual({ inApp: true });
    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
  });

  it('KAN-2792: the Inngest step succeeds after a digest email failure so it cannot retry notify', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    mockGetDigestFrequencies.mockResolvedValue({ 'user-1': 'daily' });
    mockWithUserLocks.mockRejectedValueOnce(
      new Error('advisory lock transaction timeout')
    );

    let stepAttempts = 0;
    let notifyCalls = 0;
    const stepRun = async <T,>(
      _name: string,
      fn: () => Promise<T>
    ): Promise<T> => {
      stepAttempts++;
      return fn();
    };

    await expect(
      stepRun('notify-published', () => {
        notifyCalls++;
        return service.notify({
          orgId: 'org-1',
          category: 'announcements',
          title: 'Subject',
          message: 'Message',
          digest: true,
        });
      })
    ).resolves.toEqual({ inApp: true });

    expect(stepAttempts).toBe(1);
    expect(notifyCalls).toBe(1);
    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
  });

  it('KAN-2792: a throwing immediate email send leaves the in-app row and notify resolves', async () => {
    mockGetTeam.mockResolvedValue({
      users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
    });
    vi.mocked(emailService.sendEmail).mockRejectedValueOnce(
      new Error('email provider unavailable')
    );

    await expect(
      service.notify({
        orgId: 'org-1',
        category: 'announcements',
        title: 'Subject',
        message: 'Message',
      })
    ).resolves.toEqual({ inApp: true });

    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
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
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });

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
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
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
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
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
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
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
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });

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
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });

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
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });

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
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });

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
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });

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
    const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });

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

  describe('notifyPostPublishFailure', () => {
    it('redacts credential-bearing errMessage in the message and metadata', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });

      await service.notifyPostPublishFailure(
        'org-1',
        'Facebook',
        'post-1',
        undefined,
        'Outbound request to https://graph.facebook.com/v20.0/oauth/access_token?client_secret=topsecret&code=authcode&fb_exchange_token=exchange-token&access_token=live-token timed out after 30000ms'
      );

      const options = notifySpy.mock.calls[0][0];
      expect(options.message).not.toContain('topsecret');
      expect(options.message).not.toContain('authcode');
      expect(options.message).not.toContain('exchange-token');
      expect(options.message).not.toContain('live-token');
      expect(options.message).toContain('[REDACTED]');
      expect(options.metadata.errMessage).not.toContain('topsecret');
      expect(options.metadata.errMessage).toContain('[REDACTED]');
    });
  });

  describe('notifyPostPublishOutcomeUnknown', () => {
    it('redacts credential-bearing errMessage in the message and metadata', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });

      await service.notifyPostPublishOutcomeUnknown(
        'org-1',
        'Facebook',
        'post-1',
        'Outbound request to https://graph.facebook.com/v20.0/me?access_token=live-token timed out after 30000ms'
      );

      const options = notifySpy.mock.calls[0][0];
      expect(options.message).not.toContain('live-token');
      expect(options.message).toContain('access_token=[REDACTED]');
      expect(options.metadata.errMessage).not.toContain('live-token');
    });

    it('sends a neutral verification notice with no failure wording', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyPostPublishOutcomeUnknown(
        'org-1',
        'X',
        'post-1',
        'Publish outcome unknown: verify the channel.'
      );

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          category: 'post_failed',
          title: 'Post publish status needs verification',
        })
      );
      const options = notifySpy.mock.calls[0][0];
      expect(options.message).toContain('unknown');
      expect(options.message).toContain('Verify the channel');
      expect(options.title).not.toMatch(/failure|could not be published/i);
      expect(options.message).not.toMatch(/failure|could not be published/i);
      expect(options.link).toBeUndefined();
      expect(options.metadata.releaseURLs).toBeUndefined();
    });

    it('names each already-resolved destination and links its release URL on a partial outcome_unknown', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
      const releaseURL =
        'https://www.reddit.com/r/one/comments/abc123/a_title/,https://www.reddit.com/r/two/comments/def456/a_title/';

      await service.notifyPostPublishOutcomeUnknown(
        'org-1',
        'Reddit',
        'post-1',
        'Publish outcome unknown: verify the channel.',
        releaseURL
      );

      const options = notifySpy.mock.calls[0][0];
      expect(options.message).toContain(
        'r/one (https://www.reddit.com/r/one/comments/abc123/a_title/)'
      );
      expect(options.message).toContain(
        'r/two (https://www.reddit.com/r/two/comments/def456/a_title/)'
      );
      expect(options.message).toContain('Verify the channel');
      expect(options.title).not.toMatch(/failure|could not be published/i);
      expect(options.message).not.toMatch(/failure|could not be published/i);
      expect(options.link).toBe(
        'https://www.reddit.com/r/one/comments/abc123/a_title/'
      );
      expect(options.metadata.releaseURL).toBe(releaseURL);
      expect(options.metadata.releaseURLs).toEqual([
        'https://www.reddit.com/r/one/comments/abc123/a_title/',
        'https://www.reddit.com/r/two/comments/def456/a_title/',
      ]);
    });

    it('does not repeat resolved URLs already named in the review message', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
      const releaseURL =
        'https://www.reddit.com/r/one/comments/abc123/a_title/';

      await service.notifyPostPublishOutcomeUnknown(
        'org-1',
        'Reddit',
        'post-1',
        `Publish outcome unknown: verify the channel. Already published: r/one (${releaseURL}).`,
        releaseURL
      );

      const options = notifySpy.mock.calls[0][0];
      expect(options.message.split(releaseURL)).toHaveLength(2);
    });
  });

  describe('notifyPostPublished', () => {
    it('links the first of several destinations and lists every URL', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });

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
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });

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
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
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

  describe('notifyGeneratedImageSaved', () => {
    it('targets the requester with an in-app-only deep link to the saved file', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyGeneratedImageSaved('org-1', 'user-1', {
        id: 'file 1',
        name: 'generated-123.png',
        path: 'http://localhost/uploads/generated-123.png',
      });

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          category: 'media',
          link: '/files?fileId=file%201',
          targetUserIds: ['user-1'],
          inAppTargetUserId: 'user-1',
          metadata: {
            fileId: 'file 1',
            name: 'generated-123.png',
            path: 'http://localhost/uploads/generated-123.png',
            source: 'generated-image',
          },
          channels: { email: false, push: false, inApp: true, comms: false },
        })
      );
      expect(notifySpy.mock.calls[0][0].message).toContain('generated-123.png');
    });
  });

  describe('notifyRecordedVoiceoverSaved', () => {
    it('targets the recording uploader with an in-app-only Files notice', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });

      await service.notifyRecordedVoiceoverSaved('org-1', 'user-1', {
        id: 'file-rec',
        name: 'voiceover-123.webm',
        path: '/uploads/org-1/voiceover-123.webm',
      });

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          category: 'media',
          title: 'Recorded voiceover saved to Files',
          message: 'Your recorded voiceover is saved in Files.',
          link: '/files',
          targetUserIds: ['user-1'],
          inAppTargetUserId: 'user-1',
          metadata: {
            fileId: 'file-rec',
            name: 'voiceover-123.webm',
            path: '/uploads/org-1/voiceover-123.webm',
            operation: 'voiceover-recording',
          },
          channels: { email: false, push: false, inApp: true, comms: false },
        })
      );
    });

    it('addresses the in-app row only to the uploader with no email', async () => {
      mockGetTeam.mockResolvedValue({
        users: [
          { user: { id: 'user-1', email: 'a@b.com' } },
          { user: { id: 'user-2', email: 'b@b.com' } },
        ],
      });

      await service.notifyRecordedVoiceoverSaved('org-1', 'user-1', {
        id: 'file-rec',
        name: 'voiceover-123.webm',
        path: '/uploads/org-1/voiceover-123.webm',
      });

      expect(mockCreateNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          targetUserId: 'user-1',
          type: 'media',
          link: '/files',
        })
      );
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('notifyMediaProviderQuota', () => {
    it('targets all active owners with a fixed settings link and preference-gated channels', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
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

      expect(notifySpy).toHaveBeenCalledTimes(2);
      for (const ownerId of ['owner-1', 'owner-2']) {
        expect(notifySpy).toHaveBeenCalledWith(expect.objectContaining({
          orgId: 'org-1',
          category: 'media',
          link: '/settings/content/ai-media',
          targetUserIds: [ownerId],
          inAppTargetUserId: ownerId,
          channels: { email: true, push: false, inApp: true, comms: false },
        }));
      }
      for (const [options] of notifySpy.mock.calls) {
        expect(options.override).toBeUndefined();
        expect(options.message).toContain('replicate');
      }
    });

    it('does not call notify when the organization has no active owners', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
      mockGetTeam.mockResolvedValue({
        users: [{ user: { id: 'admin', email: 'admin@b.com' }, roleRef: { key: 'admin' } }],
      });

      await service.notifyMediaProviderQuota('org-1', 'fal');
      expect(notifySpy).not.toHaveBeenCalled();
    });
  });

  describe('notifyGeneratedImageSaved', () => {
    it('targets the requester with an in-app-only deep link to the saved file', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyGeneratedImageSaved('org-1', 'user-1', {
        id: 'file 1',
        name: 'generated-123.png',
        path: 'http://localhost/uploads/generated-123.png',
      });

      expect(notifySpy).toHaveBeenCalledWith(expect.objectContaining({
        orgId: 'org-1',
        category: 'media',
        link: '/files?fileId=file%201',
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        metadata: {
          fileId: 'file 1',
          name: 'generated-123.png',
          path: 'http://localhost/uploads/generated-123.png',
          source: 'generated-image',
        },
        channels: { email: false, push: false, inApp: true, comms: false },
      }));
      expect(notifySpy.mock.calls[0][0].message).toContain('generated-123.png');
    });

    it('addresses the in-app row only to the requester, with no email', async () => {
      mockGetTeam.mockResolvedValue({
        users: [
          { user: { id: 'user-1', email: 'a@b.com' } },
          { user: { id: 'user-2', email: 'b@b.com' } },
        ],
      });

      await service.notifyGeneratedImageSaved('org-1', 'user-1', {
        id: 'file-1',
        name: 'generated-123.png',
        path: 'http://localhost/uploads/generated-123.png',
      });

      expect(mockCreateNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          targetUserId: 'user-1',
          type: 'media',
          link: '/files?fileId=file-1',
        })
      );
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('notifyMagicGrabBackgroundNotSaved', () => {
    it('records an in-app-only notice for the requester pointing at billing when storage is full', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMagicGrabBackgroundNotSaved('org-1', 'user-1', 'storage-quota');

      expect(notifySpy).toHaveBeenCalledWith(expect.objectContaining({
        orgId: 'org-1',
        category: 'media',
        link: '/billing',
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        metadata: { reason: 'storage-quota', requestedBy: 'user-1' },
        channels: { email: false, push: false, inApp: true, comms: false },
      }));
      const sent = notifySpy.mock.calls[0][0];
      expect(sent.title).toContain('storage is full');
      expect(sent.message).toContain('billed');
    });

    it('points at Files when the background save failed for a non-quota reason', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMagicGrabBackgroundNotSaved('org-1', 'user-1', 'save-failed');

      const sent = notifySpy.mock.calls[0][0];
      expect(sent.link).toBe('/files');
      expect(sent.inAppTargetUserId).toBe('user-1');
      expect(sent.metadata).toEqual({ reason: 'save-failed', requestedBy: 'user-1' });
      expect(sent.message).toContain('billed');
    });
  });

  describe('notifyGeneratedImageNotSaved', () => {
    it('sends an in-app-only notice to the requester when the result download failed', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyGeneratedImageNotSaved('org-1', 'user-1', 'download-failed');

      expect(notifySpy).toHaveBeenCalledWith(expect.objectContaining({
        orgId: 'org-1',
        category: 'media',
        title: 'Generated image not saved',
        link: '/files',
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        metadata: { reason: 'download-failed', requestedBy: 'user-1' },
        channels: { email: false, push: false, inApp: true, comms: false },
      }));
      expect(notifySpy.mock.calls[0][0].message).toContain('could not be downloaded');
    });

    it('describes a save failure when the byte write could not be filed', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyGeneratedImageNotSaved('org-1', 'user-1', 'save-failed');

      expect(notifySpy.mock.calls[0][0].message).toContain('saving it to Files failed');
      expect(notifySpy.mock.calls[0][0].link).toBe('/files');
      expect(notifySpy.mock.calls[0][0].targetUserIds).toEqual(['user-1']);
      expect(notifySpy.mock.calls[0][0].inAppTargetUserId).toBe('user-1');
    });
  });

  describe('notifyGeneratedImageNotSaved', () => {
    it('records an in-app-only notice for the requester pointing at billing when storage is full', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyGeneratedImageNotSaved('org-1', 'user-1', 'storage-quota');

      expect(notifySpy).toHaveBeenCalledWith(expect.objectContaining({
        orgId: 'org-1',
        category: 'media',
        link: '/billing',
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        metadata: { reason: 'storage-quota', requestedBy: 'user-1' },
        channels: { email: false, push: false, inApp: true, comms: false },
      }));
      const sent = notifySpy.mock.calls[0][0];
      expect(sent.title).toContain('storage is full');
      expect(sent.message).toContain('billed');
    });

    it('points at Files when the save failed for a non-quota reason', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyGeneratedImageNotSaved('org-1', 'user-1', 'save-failed');

      const sent = notifySpy.mock.calls[0][0];
      expect(sent.link).toBe('/files');
      expect(sent.inAppTargetUserId).toBe('user-1');
      expect(sent.metadata).toEqual({ reason: 'save-failed', requestedBy: 'user-1' });
      expect(sent.message).toContain('billed');
    });
  });

  describe('notifyMediaSaveFailed', () => {
    it('records one durable in-app media notice for the uploader and escapes names', async () => {
      mockGetTeam.mockResolvedValue({
        users: [
          { user: { id: 'user-1', email: 'a@b.com' } },
          { user: { id: 'user-2', email: 'b@b.com' } },
        ],
      });
      mockEnsureDefaultsForUsers.mockResolvedValue({
        'user-1': {
          masters: { email: true, push: true, inApp: true },
          categories: {
            media: { email: false, push: false, inApp: true },
          },
        },
        'user-2': {
          masters: { email: true, push: true, inApp: true },
          categories: {
            media: { email: false, push: false, inApp: true },
          },
        },
      });

      await service.notifyMediaSaveFailed({
        orgId: 'org-1',
        userId: 'user-1',
        files: [
          'a.png',
          '<img src=x onerror=alert(1)>.png',
          'https://evil.example/x.png',
          'd.png',
        ],
        total: 6,
        status: 402,
      });

      expect(mockCreateNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          // Private to the uploader: another org member must not see the names.
          targetUserId: 'user-1',
          type: 'media',
          title: 'Files were not added to your media library',
          link: '/files',
          content: expect.stringContaining(
            'a.png, &lt;img src=x onerror=alert(1)&gt;.png, https&#58;//evil.example/x.png +3'
          ),
          metadata: expect.objectContaining({
            source: 'save-media',
            total: 6,
            status: 402,
          }),
        })
      );
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(mockCommsSendToUsers).not.toHaveBeenCalled();
    });

    it('does nothing when the client reports no files', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaSaveFailed({
        orgId: 'org-1',
        userId: 'user-1',
        files: [],
      });

      expect(notifySpy).not.toHaveBeenCalled();
    });
  });

  describe('notifyMediaBulkSaveFailed', () => {
    it('names saved rows and refused exports with cleanup status, escaping user content', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaBulkSaveFailed({
        orgId: 'org-1',
        userId: 'user-1',
        saved: ['a.png', '<b>saved</b>.png'],
        refused: [
          {
            name: '<img src=x onerror=alert(1)>.png',
            path: 'https://evil.example/uploads/org-1/x.png',
            removed: false,
          },
          {
            name: 'removed.png',
            path: '/uploads/org-1/removed.png',
            removed: true,
          },
        ],
        status: 402,
        detail: 'Hosted storage limit reached',
      });

      expect(notifySpy).toHaveBeenCalledWith({
        orgId: 'org-1',
        category: 'media',
        title: 'Some files were not added to Files',
        message: expect.stringContaining(
          'Saved to Files: a.png, &lt;b&gt;saved&lt;/b&gt;.png.'
        ),
        link: '/files',
        metadata: expect.objectContaining({
          source: 'save-media',
          outcome: 'bulk-save-failed',
          saved: ['a.png', '<b>saved</b>.png'],
          refused: [
            expect.objectContaining({ name: '<img src=x onerror=alert(1)>.png', removed: false }),
            expect.objectContaining({ name: 'removed.png', removed: true }),
          ],
          status: 402,
          detail: 'Hosted storage limit reached',
        }),
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true, comms: false },
      });
      const message = notifySpy.mock.calls[0][0].message;
      expect(message).toContain(
        '&lt;img src=x onerror=alert(1)&gt;.png'
      );
      expect(message).toContain('remains in storage at https&#58;//evil.example/uploads/org-1/x.png');
      expect(message).toContain('removed.png" (removed from storage)');
      expect(message).toContain('Hosted storage limit reached');
      expect(message).not.toContain('<img');
      expect(message).not.toContain('https://evil.example');
    });

    it('reports only refused exports when no rows were saved', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaBulkSaveFailed({
        orgId: 'org-1',
        userId: 'user-1',
        saved: [],
        refused: [{ name: 'a.png', path: '/uploads/org-1/a.png', removed: true }],
        status: 404,
      });

      const options = notifySpy.mock.calls[0][0];
      expect(options.title).toBe('Files were not added to your media library');
      expect(options.message).toContain('a.png" (removed from storage)');
      expect(options.message).not.toContain('Saved to Files');
    });

    it('does nothing when there is nothing to report', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaBulkSaveFailed({
        orgId: 'org-1',
        userId: 'user-1',
        saved: [],
        refused: [],
      });

      expect(notifySpy).not.toHaveBeenCalled();
    });

    it('names every remaining path when both source and copy cleanup failed', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
      const sourcePath = 'https://app.example.com/uploads/org-1/a.png';
      const copiedPath = 'https://byo.example.com/org-1/copied.png';

      await service.notifyMediaBulkSaveFailed({
        orgId: 'org-1',
        userId: 'user-1',
        saved: [],
        refused: [
          {
            name: 'a.png',
            path: sourcePath,
            removed: false,
            remainingPaths: [sourcePath, copiedPath],
          },
        ],
      });

      const options = notifySpy.mock.calls[0][0];
      expect(options.message).toContain(
        'remains in storage at https&#58;//app.example.com/uploads/org-1/a.png, https&#58;//byo.example.com/org-1/copied.png'
      );
      expect(options.metadata.refused[0].remainingPaths).toEqual([
        sourcePath,
        copiedPath,
      ]);
    });

    it('caps visible saved and refused names while keeping the full metadata', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaBulkSaveFailed({
        orgId: 'org-1',
        userId: 'user-1',
        saved: ['a.png', 'b.png', 'c.png', 'd.png', 'e.png'],
        refused: [
          { name: 'r1.png', path: '/uploads/org-1/r1.png', removed: false },
          { name: 'r2.png', path: '/uploads/org-1/r2.png', removed: false },
          { name: 'r3.png', removed: true },
          { name: 'r4.png', removed: true },
        ],
      });

      const options = notifySpy.mock.calls[0][0];
      expect(options.message).toContain('a.png, b.png, c.png +2');
      expect(options.message).toContain('+1 more');
      expect(options.metadata.saved).toHaveLength(5);
      expect(options.metadata.refused).toHaveLength(4);
    });
  });

  describe('notifyMediaSaveFailed', () => {
    it('writes one in-app media notice for the requester with the reason and remaining path', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaSaveFailed({
        orgId: 'org-1',
        userId: 'user-1',
        fileName: 'asset.png',
        path: 'https://cdn.example.com/uploads/asset.png',
        status: 404,
        detail: 'Storage object not found',
      });

      expect(notifySpy).toHaveBeenCalledWith({
        orgId: 'org-1',
        category: 'media',
        title: 'A finished upload was not added to Files',
        message: expect.stringContaining('https://cdn.example.com/uploads/asset.png'),
        link: '/files',
        metadata: {
          fileName: 'asset.png',
          path: 'https://cdn.example.com/uploads/asset.png',
          status: 404,
          reason: 'save-media',
        },
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true, comms: false },
      });
      expect(notifySpy.mock.calls[0][0].message).toContain('Storage object not found');
    });

    it('reports that cleanup removed the object when discard succeeded', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaSaveFailed({
        orgId: 'org-1',
        userId: 'user-1',
        fileName: 'asset.png',
        path: '/uploads/org-1/asset.png',
        status: 413,
        detail: 'Storage quota exceeded',
        removed: true,
      });

      const options = notifySpy.mock.calls[0][0];
      expect(options.message).toContain('was removed from storage');
      expect(options.message).not.toContain('remains in storage');
      expect(options.metadata).toEqual({
        fileName: 'asset.png',
        path: '/uploads/org-1/asset.png',
        status: 413,
        reason: 'save-media',
        removed: true,
      });
    });

    it('discloses a remaining cross-provider copy when the source path was removed', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaSaveFailed({
        orgId: 'org-1',
        userId: 'user-1',
        fileName: 'asset.png',
        path: 'https://app.example.com/uploads/org-1/asset.png',
        status: 402,
        detail: 'Hosted storage limit reached',
        sourcePathRemoved: true,
        remainingPaths: ['https://cdn-b.example.com/copied-asset.png'],
      });

      const options = notifySpy.mock.calls[0][0];
      expect(options.message).toContain(
        'The unsaved object at https://app.example.com/uploads/org-1/asset.png was removed from storage.'
      );
      expect(options.message).toContain(
        'The copied destination object remains in storage at https://cdn-b.example.com/copied-asset.png.'
      );
      expect(options.metadata).toEqual({
        fileName: 'asset.png',
        path: 'https://app.example.com/uploads/org-1/asset.png',
        status: 402,
        reason: 'save-media',
        remainingPaths: ['https://cdn-b.example.com/copied-asset.png'],
      });
    });

    it('discloses both the source and a remaining copied destination when neither was removed', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaSaveFailed({
        orgId: 'org-1',
        userId: 'user-1',
        fileName: 'asset.png',
        path: 'https://app.example.com/uploads/org-1/asset.png',
        status: 500,
        remainingPaths: ['https://cdn-b.example.com/copied-asset.png'],
      });

      const options = notifySpy.mock.calls[0][0];
      expect(options.message).toContain(
        'The finished file remains in storage at https://app.example.com/uploads/org-1/asset.png.'
      );
      expect(options.message).toContain(
        'The copied destination object remains in storage at https://cdn-b.example.com/copied-asset.png.'
      );
      expect(options.metadata).not.toHaveProperty('removed');
      expect(options.metadata.remainingPaths).toEqual([
        'https://cdn-b.example.com/copied-asset.png',
      ]);
    });

    it('reports a leftover duplicate copy accurately when a concurrent save succeeded', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaSaveFailed({
        orgId: 'org-1',
        userId: 'user-1',
        fileName: 'asset.png',
        path: 'https://cdn-b.example.com/duplicate-asset.png',
        duplicateCopy: true,
        remainingPaths: ['https://cdn-b.example.com/duplicate-asset.png'],
      });

      const options = notifySpy.mock.calls[0][0];
      expect(options.title).toBe('A duplicate upload copy was not removed');
      expect(options.message).toContain('was saved');
      expect(options.message).toContain(
        'https://cdn-b.example.com/duplicate-asset.png'
      );
      expect(options.metadata).toEqual({
        fileName: 'asset.png',
        path: 'https://cdn-b.example.com/duplicate-asset.png',
        reason: 'save-media-duplicate',
        remainingPaths: ['https://cdn-b.example.com/duplicate-asset.png'],
      });
      expect(options.targetUserIds).toEqual(['user-1']);
      expect(options.channels).toEqual({
        email: false,
        push: false,
        inApp: true,
        comms: false,
      });
    });

    it('falls back to a generic reason and org-wide fan-out without a user', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyMediaSaveFailed({
        orgId: 'org-1',
        fileName: '',
        path: '/uploads/org-1/asset.png',
      });

      expect(notifySpy.mock.calls[0][0].targetUserIds).toBeUndefined();
      expect(notifySpy.mock.calls[0][0].message).toContain('the save request was refused');
    });
  });

  describe('notifyPostRescheduleFailure', () => {
    it('records a durable in-app post_failed notice with a held-posts link', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);

      await service.notifyPostRescheduleFailure('org-1', 'post-1');

      expect(notifySpy).toHaveBeenCalledWith({
        orgId: 'org-1',
        category: 'post_failed',
        title: 'A recurring series could not be rescheduled',
        message:
          'The new date was saved, but the recurring series could not be restarted. It is on hold — open Held posts on the calendar and choose a new date.',
        link: '/posts?held=1',
        metadata: { postId: 'post-1' },
        channels: { email: false, push: false, inApp: true, comms: false },
      });
    });
  });

  describe('broadcast', () => {
    it('A-06: sends to all members when no filters are provided', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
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
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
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
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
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
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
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
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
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
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue({ inApp: true });
      mockGetTeam.mockResolvedValue({
        users: [{ user: { id: 'user-1', email: 'a@b.com' }, roleRef: { key: 'admin' } }],
      });

      await service.broadcast('org-1', { title: 'Subject', message: 'Message' });

      expect(notifySpy.mock.calls[0][0].metadata).toBeUndefined();
    });
  });

  describe('secret redaction', () => {
    it('redacts access_token from post-publish failure message and metadata', async () => {
      const notifySpy = vi.spyOn(service, 'notify').mockResolvedValue(undefined);
      const raw =
        'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=SECRET123 timed out after 30000ms';

      await service.notifyPostPublishFailure('org-1', 'Threads', 'post-1', undefined, raw);

      const payload = notifySpy.mock.calls[0][0];
      expect(payload.message).not.toContain('SECRET123');
      expect(payload.message).toContain('access_token=[REDACTED]');
      expect(JSON.stringify(payload.metadata)).not.toContain('SECRET123');
      expect(payload.metadata.errMessage).toContain('access_token=[REDACTED]');
    });

    it('redacts credentials from every notification delivery channel', async () => {
      mockGetTeam.mockResolvedValue({
        users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
      });
      mockEnsureDefaultsForUsers.mockResolvedValue({
        'user-1': {
          masters: { email: true, push: true, inApp: true },
          categories: {
            post_failed: { email: true, push: true, inApp: true },
          },
        },
      });

      await service.notifyPostPublishFailure(
        'org-1',
        'Signature: Bob',
        'post-1',
        undefined,
        'timeout at https://graph.threads.net/v1.0/1/threads?access_token=SECRET123'
      );

      const expectedMessage =
        'Your post on Signature: Bob could not be published. timeout at https://graph.threads.net/v1.0/1/threads?access_token=[REDACTED]';
      expect(emailService.sendEmail).toHaveBeenCalledWith(
        'a@b.com',
        'Post publish failure',
        expectedMessage,
        'top',
        undefined
      );
      const created = mockCreateNotification.mock.calls[0][0];
      expect(created.title).toBe('Post publish failure');
      expect(created.content).toBe(expectedMessage);
      expect(created.metadata.integrationName).toBe('Signature: Bob');
      expect(JSON.stringify(created)).not.toContain('SECRET');
      expect(JSON.stringify(created)).toContain('[REDACTED]');
    });

    it('preserves user-authored post_failed text while redacting error metadata', async () => {
      mockGetTeam.mockResolvedValue({
        users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
      });

      await service.notify({
        orgId: 'org-1',
        category: 'post_failed',
        title: 'Post failed on Signature: Bob',
        message:
          'Your post on Signature: Bob could not be published. password: y ?code=X',
        metadata: {
          postId: 'post-1',
          integrationName: 'Signature: Bob',
          errorMessage: 'request https://api.example/?access_token=SECRET456 failed',
          error_message: 'client_secret=SECRET789',
          content: 'password: y ?code=X',
        },
        channels: { email: true, push: true, inApp: true, comms: false },
      });

      expect(emailService.sendEmail).toHaveBeenCalledWith(
        'a@b.com',
        'Post failed on Signature: Bob',
        'Your post on Signature: Bob could not be published. password: y ?code=X',
        'top',
        undefined
      );
      const created = mockCreateNotification.mock.calls[0][0];
      expect(created.content).toBe(
        'Your post on Signature: Bob could not be published. password: y ?code=X'
      );
      expect(created.metadata).toEqual({
        postId: 'post-1',
        integrationName: 'Signature: Bob',
        errorMessage: 'request https://api.example/?access_token=[REDACTED] failed',
        error_message: 'client_secret=[REDACTED]',
        content: 'password: y ?code=X',
      });
    });

    it('keeps layered post-publish redaction idempotent through actual notify delivery', async () => {
      mockGetTeam.mockResolvedValue({
        users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
      });
      const raw =
        'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=SECRET123 timed out after 30000ms';

      await service.notifyPostPublishFailure(
        'org-1',
        'Threads',
        'post-1',
        undefined,
        raw
      );

      const expected =
        'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=[REDACTED] timed out after 30000ms';
      const created = mockCreateNotification.mock.calls[0][0];
      expect(created.content).toBe(
        `Your post on Threads could not be published. ${expected}`
      );
      expect(created.content).not.toContain('[REDACTED]]');
      expect(created.metadata).toEqual({
        postId: 'post-1',
        integrationName: 'Threads',
        subStep: undefined,
        errMessage: expected,
      });
      expect(emailService.sendEmail).toHaveBeenCalledWith(
        'a@b.com',
        'Post publish failure',
        `Your post on Threads could not be published. ${expected}`,
        'top',
        undefined
      );
    });

    it('preserves user-authored notification text and metadata while redacting error fields', async () => {
      mockGetTeam.mockResolvedValue({
        users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
      });
      const prose =
        'Use https://shop.example/?code=X password: y — Signature: Bob (basic information, error code: 500, key: value).';

      await service.notify({
        orgId: 'org-1',
        category: 'comments',
        title: 'New reply from Signature: Bob',
        message: prose,
        metadata: {
          postId: 'post-1',
          code: 'E123',
          key: 'not-secret',
          content: prose,
          replyMessage: 'password: y',
          authorName: 'Signature: Bob',
          token: 'user-value',
          secret: 'user-value',
          signature: 'Bob',
          cookie: 'user-value',
          password: 'y',
          error:
            'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=SECRET123 timed out',
          nested: {
            errMessage: 'client_secret=SECRET456',
            content: prose,
          },
        },
        channels: { email: true, push: true, inApp: true, comms: false },
      });

      expect(emailService.sendEmail).toHaveBeenCalledWith(
        'a@b.com',
        'New reply from Signature: Bob',
        prose,
        'top',
        undefined
      );
      const created = mockCreateNotification.mock.calls[0][0];
      expect(created.title).toBe('New reply from Signature: Bob');
      expect(created.content).toBe(prose);
      expect(created.metadata).toEqual({
        postId: 'post-1',
        code: 'E123',
        key: 'not-secret',
        content: prose,
        replyMessage: 'password: y',
        authorName: 'Signature: Bob',
        token: 'user-value',
        secret: 'user-value',
        signature: 'Bob',
        cookie: 'user-value',
        password: 'y',
        error:
          'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=[REDACTED] timed out',
        nested: {
          errMessage: 'client_secret=[REDACTED]',
          content: prose,
        },
      });
    });

    it('preserves ordinary post content in comment digest HTML', async () => {
      mockGetTeam.mockResolvedValue({
        users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
      });
      mockGetDigestFrequencies.mockResolvedValue({ 'user-1': 'instant' });
      const content =
        'Use https://shop.example/?code=SAVE20 password: y — Signature: Bob (basic information, error code: 500, key: value).';

      await service.notifyCommentDigest('org-1', 8, [
        {
          id: 'post-1',
          content,
          integration: { name: 'Threads' },
          socialComments: Array.from({ length: 6 }, (_, index) => ({
            id: `comment-${index}`,
          })),
          _count: { socialComments: 6 },
        },
      ]);

      const html = vi.mocked(emailService.sendEmail).mock.calls[0][2];
      expect(html).toContain(content);
      expect(html).not.toContain('[REDACTED]');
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

  describe('updatePreferences digest queue reconciliation', () => {
    const queuedRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'q-1',
      title: 'T1',
      message: 'M1',
      html: null,
      category: 'comments',
      createdAt: new Date(),
      deliveryId: 'd-1',
      deliveryEnqueuedAt: null,
      deliveryClaimToken: 'c-1',
      deliveryLeaseUntil: new Date(Date.now() + 60_000),
      ...overrides,
    });

    it('flushes pending queued digests when switching daily -> instant', async () => {
      mockGetOrganizationIdsForUser.mockResolvedValue(['org-1']);
      mockClaimPendingForUser
        .mockResolvedValueOnce([queuedRow()])
        .mockResolvedValueOnce([]);

      const result = await service.updatePreferences('user-1', {
        digestFrequency: 'instant',
      });

      expect(result.digestFrequency).toBe('instant');
      expect(mockGetUserEmail).toHaveBeenCalledWith('user-1');
      expect(emailService.sendEmailSync).toHaveBeenCalledWith(
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>T1</strong><br/>M1</p>',
        undefined,
        undefined,
        'digest_delivery_d-1'
      );
      expect(mockMarkDeliveryEnqueued).toHaveBeenCalledWith('d-1', 'c-1');
      expect(mockDeleteByDeliveryId).toHaveBeenCalledWith('d-1', 'c-1');
      expect(mockDeleteForUserAcrossOrganizations).not.toHaveBeenCalled();
      expect(mockUpdatePreferences).toHaveBeenCalled();
    });

    it('flushes weekly queued items with the weekly subject when switching weekly -> instant', async () => {
      mockGetPreferences.mockResolvedValue({
        ...defaultPreferenceData,
        digestFrequency: 'weekly',
      });
      mockGetOrganizationIdsForUser.mockResolvedValue(['org-1']);
      mockClaimPendingForUser
        .mockResolvedValueOnce([queuedRow()])
        .mockResolvedValueOnce([]);

      await service.updatePreferences('user-1', { digestFrequency: 'instant' });

      expect(emailService.sendEmailSync).toHaveBeenCalledWith(
        'a@b.com',
        '[Postmill] Weekly digest',
        '<p><strong>T1</strong><br/>M1</p>',
        undefined,
        undefined,
        'digest_delivery_d-1'
      );
    });

    it('does not touch a batch owned by an in-flight cron delivery', async () => {
      mockGetOrganizationIdsForUser.mockResolvedValue(['org-1']);
      // The claim service returns no rows for a batch another caller owns.
      mockClaimPendingForUser.mockResolvedValueOnce([]);

      await service.updatePreferences('user-1', { digestFrequency: 'instant' });

      expect(mockClaimPendingForUser).toHaveBeenCalledTimes(1);
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
      expect(mockMarkDeliveryEnqueued).not.toHaveBeenCalled();
      expect(mockDeleteByDeliveryId).not.toHaveBeenCalled();
      expect(mockReleaseDeliveryClaim).not.toHaveBeenCalled();
    });

    it('keeps the old frequency and the claimed batch when the flush send fails', async () => {
      mockGetOrganizationIdsForUser.mockResolvedValue(['org-1']);
      mockClaimPendingForUser.mockResolvedValueOnce([queuedRow()]);
      vi.mocked(emailService.sendEmailSync).mockRejectedValueOnce(
        new Error('smtp down')
      );

      await expect(
        service.updatePreferences('user-1', { digestFrequency: 'instant' })
      ).rejects.toThrow('smtp down');

      expect(mockDeleteByDeliveryId).not.toHaveBeenCalled();
      expect(mockReleaseDeliveryClaim).toHaveBeenCalledWith('d-1', 'c-1');
      // The upsert commits before the flush; a failed flush rejects the write
      // and compensates by restoring the previous frequency.
      expect(mockUpdatePreferences).toHaveBeenCalledTimes(1);
      expect(mockRestoreDigestFrequency).toHaveBeenCalledWith(
        'user-1',
        'instant',
        'daily'
      );
    });

    it('discards pending rows when switching to never', async () => {
      await service.updatePreferences('user-1', { digestFrequency: 'never' });

      expect(mockDeleteForUserAcrossOrganizations).toHaveBeenCalledWith(
        'user-1',
        mockTransactionClient
      );
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
    });

    it('keeps pending rows when switching daily <-> weekly', async () => {
      await service.updatePreferences('user-1', { digestFrequency: 'weekly' });

      expect(mockDeleteForUserAcrossOrganizations).not.toHaveBeenCalled();
      expect(mockDeleteByDeliveryId).not.toHaveBeenCalled();
      expect(mockClaimPendingForUser).not.toHaveBeenCalled();
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
    });

    it('drops stale rows when switching from instant to a batched frequency', async () => {
      mockGetPreferences.mockResolvedValue({
        ...defaultPreferenceData,
        digestFrequency: 'instant',
      });

      await service.updatePreferences('user-1', { digestFrequency: 'daily' });

      expect(mockDeleteForUserAcrossOrganizations).toHaveBeenCalledWith(
        'user-1',
        mockTransactionClient
      );
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
    });

    it('does not touch the queue when the frequency is unchanged', async () => {
      await service.updatePreferences('user-1', { digestFrequency: 'daily' });

      expect(mockDeleteForUserAcrossOrganizations).not.toHaveBeenCalled();
      expect(mockDeleteByDeliveryId).not.toHaveBeenCalled();
      expect(mockClaimPendingForUser).not.toHaveBeenCalled();
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
    });

    it('KAN-2791: deletes an undefined-send batch and continues to later batches', async () => {
      mockGetOrganizationIdsForUser.mockResolvedValue(['org-1']);
      mockClaimPendingForUser
        .mockResolvedValueOnce([queuedRow()])
        .mockResolvedValueOnce([
          queuedRow({ id: 'q-2', deliveryId: 'd-2', title: 'T2', message: 'M2' }),
        ])
        .mockResolvedValueOnce([]);
      vi.mocked(emailService.sendEmailSync)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ status: 'sent', logId: 'log-2' });

      const result = await service.updatePreferences('user-1', {
        digestFrequency: 'instant',
      });

      expect(result.digestFrequency).toBe('instant');
      expect(mockClaimPendingForUser).toHaveBeenCalledTimes(3);
      expect(emailService.sendEmailSync).toHaveBeenCalledTimes(2);
      expect(mockMarkDeliveryEnqueued.mock.calls).toEqual([['d-2', 'c-1']]);
      expect(mockDeleteByDeliveryId.mock.calls).toEqual([
        ['d-1', 'c-1'],
        ['d-2', 'c-1'],
      ]);
      expect(mockReleaseDeliveryClaim).not.toHaveBeenCalled();
      expect(mockUpdatePreferences).toHaveBeenCalled();
    });

    it('KAN-2791: deletes a flush batch for a synthetic placeholder recipient without calling the provider', async () => {
      mockGetUserEmail.mockResolvedValue('fb_1@facebook.login.postmill.local');
      mockGetOrganizationIdsForUser.mockResolvedValue(['org-1']);
      mockClaimPendingForUser
        .mockResolvedValueOnce([queuedRow()])
        .mockResolvedValueOnce([
          queuedRow({ id: 'q-2', deliveryId: 'd-2', title: 'T2', message: 'M2' }),
        ])
        .mockResolvedValueOnce([]);
      vi.mocked(emailService.sendEmailSync).mockRejectedValue(
        new Error('provider rejected undeliverable domain')
      );

      const result = await service.updatePreferences('user-1', {
        digestFrequency: 'instant',
      });

      expect(result.digestFrequency).toBe('instant');
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
      expect(mockMarkDeliveryEnqueued).not.toHaveBeenCalled();
      expect(mockDeleteByDeliveryId.mock.calls).toEqual([
        ['d-1', 'c-1'],
        ['d-2', 'c-1'],
      ]);
      expect(mockReleaseDeliveryClaim).not.toHaveBeenCalled();
      expect(mockUpdatePreferences).toHaveBeenCalled();
    });

    it('keeps the claimed batch and stops when the flush send is skipped', async () => {
      mockGetOrganizationIdsForUser.mockResolvedValue(['org-1']);
      mockClaimPendingForUser.mockResolvedValueOnce([queuedRow()]);
      vi.mocked(emailService.sendEmailSync).mockResolvedValueOnce({
        status: 'skipped',
        logId: 'log-skip',
      });

      const result = await service.updatePreferences('user-1', {
        digestFrequency: 'instant',
      });

      expect(result.digestFrequency).toBe('instant');
      expect(mockClaimPendingForUser).toHaveBeenCalledTimes(1);
      expect(emailService.sendEmailSync).toHaveBeenCalledTimes(1);
      expect(mockMarkDeliveryEnqueued).not.toHaveBeenCalled();
      expect(mockDeleteByDeliveryId).not.toHaveBeenCalled();
      expect(mockReleaseDeliveryClaim).toHaveBeenCalledWith('d-1', 'c-1');
      expect(mockUpdatePreferences).toHaveBeenCalled();
    });

    it('withholds categories whose email toggle is off and deletes them with the batch', async () => {
      mockGetPreferences.mockResolvedValue({
        ...defaultPreferenceData,
        categories: {
          ...defaultPreferenceData.categories,
          comments: { email: false, push: false, inApp: true },
          analytics: { email: true, push: false, inApp: true },
        },
        digestFrequency: 'daily',
      });
      mockGetOrganizationIdsForUser.mockResolvedValue(['org-1']);
      mockClaimPendingForUser
        .mockResolvedValueOnce([
          queuedRow({ id: 'q-comment', title: 'Comment', message: 'C', category: 'comments' }),
          queuedRow({ id: 'q-analytics', title: 'Analytics', message: 'A', category: 'analytics' }),
        ])
        .mockResolvedValueOnce([
          queuedRow({
            id: 'q-comment-2',
            title: 'Comment 2',
            message: 'C2',
            category: 'comments',
            deliveryId: 'd-2',
          }),
        ])
        .mockResolvedValueOnce([]);

      await service.updatePreferences('user-1', { digestFrequency: 'instant' });

      expect(emailService.sendEmailSync).toHaveBeenCalledTimes(1);
      expect(emailService.sendEmailSync).toHaveBeenCalledWith(
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>Analytics</strong><br/>A</p>',
        undefined,
        undefined,
        'digest_delivery_d-1'
      );
      expect(mockMarkDeliveryEnqueued.mock.calls).toEqual([['d-1', 'c-1']]);
      expect(mockDeleteByDeliveryId.mock.calls).toEqual([
        ['d-1', 'c-1'],
        ['d-2', 'c-1'],
      ]);
    });

    it('discards the queue when the email master is turned off in the same instant switch', async () => {
      mockGetPreferences.mockResolvedValue({
        ...defaultPreferenceData,
        digestFrequency: 'daily',
      });
      mockGetOrganizationIdsForUser.mockResolvedValue(['org-1']);

      const result = await service.updatePreferences('user-1', {
        digestFrequency: 'instant',
        masters: { email: false },
      });

      expect(result.digestFrequency).toBe('instant');
      expect(result.masters.email).toBe(false);
      expect(mockDeleteForUserAcrossOrganizations).toHaveBeenCalledWith('user-1');
      expect(mockClaimPendingForUser).not.toHaveBeenCalled();
      expect(emailService.sendEmailSync).not.toHaveBeenCalled();
      expect(mockUpdatePreferences).toHaveBeenCalled();
    });

    it('withholds a category email opt-out saved in the same instant switch', async () => {
      mockGetPreferences.mockResolvedValue({
        ...defaultPreferenceData,
        categories: {
          ...defaultPreferenceData.categories,
          comments: { email: true, push: false, inApp: true },
          analytics: { email: true, push: false, inApp: true },
        },
        digestFrequency: 'daily',
      });
      mockGetOrganizationIdsForUser.mockResolvedValue(['org-1']);
      mockClaimPendingForUser
        .mockResolvedValueOnce([
          queuedRow({ id: 'q-comment', title: 'Comment', message: 'C', category: 'comments' }),
          queuedRow({ id: 'q-analytics', title: 'Analytics', message: 'A', category: 'analytics' }),
        ])
        .mockResolvedValueOnce([]);

      await service.updatePreferences('user-1', {
        digestFrequency: 'instant',
        categories: { comments: { email: false } },
      });

      expect(emailService.sendEmailSync).toHaveBeenCalledTimes(1);
      expect(emailService.sendEmailSync).toHaveBeenCalledWith(
        'a@b.com',
        '[Postmill] Daily digest',
        '<p><strong>Analytics</strong><br/>A</p>',
        undefined,
        undefined,
        'digest_delivery_d-1'
      );
      expect(mockMarkDeliveryEnqueued).toHaveBeenCalledWith('d-1', 'c-1');
      expect(mockDeleteByDeliveryId).toHaveBeenCalledWith('d-1', 'c-1');
    });
  });
});
