import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockCreateNotification = vi.fn().mockResolvedValue({ id: 'notif-1' });
const mockSendEmail = vi.fn().mockResolvedValue(undefined);
const mockGetTeam = vi.fn();
const mockEnsureDefaultsForUsers = vi.fn();
const mockSafeFetch = vi.fn().mockResolvedValue({ status: 200 });

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: vi.fn() },
  isInngestEnabled: () => false,
}));
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: any[]) => mockSafeFetch(...args),
  webhookSignature: () => 'sha256=test',
  webhookTimeoutMs: () => 10000,
}));
vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/notifications/notifications.repository',
  () => ({ NotificationsRepository: class {} })
);
vi.mock('@postmill-ai/nestjs-libraries/services/email.service', () => ({
  EmailService: class {},
}));
vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.repository',
  () => ({ OrganizationRepository: class {} })
);
vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-preference.service',
  () => ({ NotificationPreferenceService: class {} })
);
vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/notifications/push-notification.service',
  () => ({ PushNotificationService: class {} })
);
vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-digest.service',
  () => ({
    formatDigestBody: () => '',
    NotificationDigestService: class {},
  })
);

import { NotificationService } from './notification.service';
import { PostsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.repository';
import { WebhooksService } from '@postmill-ai/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { PostActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/post.activity';

describe('layered post-failure redaction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSafeFetch.mockResolvedValue({ status: 200 });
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
  });

  it('keeps redaction idempotent across persistence, notification, and webhook layers', async () => {
    const raw =
      'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=SECRET123 timed out after 30000ms';
    const expected =
      'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=[REDACTED] timed out after 30000ms';

    // Persistence layer: changeState writes Post.error and an Errors row.
    const update = vi.fn().mockResolvedValue({
      id: 'post-1',
      organizationId: 'org-1',
      integration: { providerIdentifier: 'threads' },
    });
    const createError = vi.fn().mockResolvedValue({});
    const postsRepository = Object.create(
      PostsRepository.prototype
    ) as PostsRepository;
    (postsRepository as any)._post = { model: { post: { update } } };
    (postsRepository as any)._errors = {
      model: { errors: { create: createError } },
    };
    await postsRepository.changeState(
      'post-1',
      'ERROR',
      'org-1',
      new Error(raw),
      []
    );
    const persisted = update.mock.calls[0][0].data.error;
    expect(persisted).toBe(expected);
    expect(createError.mock.calls[0][0].data.message).toBe(expected);

    // Notification and webhook layers: re-redact the already-persisted error.
    const notificationService = new NotificationService(
      { createNotification: mockCreateNotification } as any,
      { sendEmail: mockSendEmail, hasProvider: () => true } as any,
      { getTeam: mockGetTeam } as any,
      { ensureDefaultsForUsers: mockEnsureDefaultsForUsers } as any,
      { sendPushNotification: vi.fn(), hasProvider: () => false } as any,
      { enqueueMany: vi.fn() } as any,
      { sendToUsers: vi.fn() } as any
    );
    const webhooksService = new WebhooksService(
      {
        getWebhooks: vi.fn().mockResolvedValue([
          {
            id: 'hook-1',
            name: 'Hook',
            url: 'https://example.com/hook',
            events: ['post.failed'],
            integrations: [],
          },
        ]),
      } as any,
      {} as any
    );
    const activity = new PostActivity(
      {} as any,
      {} as any,
      notificationService,
      {} as any,
      {} as any,
      {} as any,
      webhooksService,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await activity.notifyPostFailed(
      'org-1',
      'Threads',
      'post-1',
      undefined,
      persisted
    );

    const created = mockCreateNotification.mock.calls[0][0];
    expect(created.content).toBe(
      `Your post on Threads could not be published. ${expected}`
    );
    expect(created.content).not.toContain('[REDACTED]]');
    expect(created.metadata.errMessage).toBe(expected);
    expect(mockSendEmail).toHaveBeenCalledWith(
      'a@b.com',
      'Post publish failure',
      `Your post on Threads could not be published. ${expected}`,
      'top',
      undefined
    );

    const webhookBody = JSON.parse(mockSafeFetch.mock.calls[0][1].body);
    expect(webhookBody).toEqual({
      event: 'post.failed',
      postId: 'post-1',
      integrationName: 'Threads',
      error: expected,
    });
    expect(webhookBody.error).not.toContain('[REDACTED]]');
    expect(mockSafeFetch.mock.calls[0][1].body).not.toContain('SECRET123');
  });
});
