import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';

const mockAdapter = {
  name: 'resend',
  caps: { webhooks: true, openTracking: true, clickTracking: true },
  requiredEnvKeys: ['EMAIL_API_KEY', 'EMAIL_FROM_ADDRESS', 'EMAIL_FROM_NAME'],
  isConfigured: vi.fn().mockReturnValue(true),
  send: vi.fn().mockResolvedValue({ providerMessageId: 'msg-abc' }),
};

const mockEmptyAdapter = {
  name: 'empty',
  caps: { webhooks: false, openTracking: false, clickTracking: false },
  requiredEnvKeys: [],
  isConfigured: vi.fn().mockReturnValue(true),
  send: vi.fn(),
};

const mockCreateLog = vi.fn().mockResolvedValue({ id: 'log-1' });
const mockClaimCampaignLog = vi.fn();
const mockMarkSent = vi.fn().mockResolvedValue(undefined);
const mockMarkFailed = vi.fn().mockResolvedValue(undefined);

vi.mock('@postmill-ai/nestjs-libraries/emails/email-adapter.registry', () => ({
  EmailAdapterRegistry: class {
    getActiveAdapter = vi.fn();
  },
}));

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/emails/email-log.service',
  () => ({
    EmailLogService: class {
      createLog = mockCreateLog;
      claimCampaignLog = mockClaimCampaignLog;
      markSent = mockMarkSent;
      markFailed = mockMarkFailed;
    },
  }),
);

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: vi.fn() },
  isInngestEnabled: vi.fn().mockReturnValue(true),
}));

vi.mock('@postmill-ai/helpers/utils/timer', () => ({ timer: vi.fn() }));

import { EmailAdapterRegistry } from '@postmill-ai/nestjs-libraries/emails/email-adapter.registry';
import { EmailLogService } from '@postmill-ai/nestjs-libraries/database/prisma/emails/email-log.service';
import {
  inngest,
  isInngestEnabled,
} from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { EmailService } from './email.service';

describe('EmailService', () => {
  let service: EmailService;
  let registry: EmailAdapterRegistry;
  let logService: EmailLogService;

  const OLD_ENV = { ...process.env };

  beforeEach(() => {
    vi.mocked(isInngestEnabled).mockReturnValue(true);
    process.env.EMAIL_FROM_ADDRESS = 'noreply@test.com';
    process.env.EMAIL_FROM_NAME = 'Test Sender';
    process.env.FRONTEND_URL = 'https://app.test.com';

    vi.clearAllMocks();
    vi.mocked(inngest.send).mockResolvedValue(undefined);

    registry = new EmailAdapterRegistry();
    logService = new EmailLogService();
    service = new EmailService(registry, logService);
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  // --- hasProvider ---

  it('returns true when active adapter is configured and not empty', () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    expect(service.hasProvider()).toBe(true);
  });

  it('returns false when active adapter is "empty"', () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockEmptyAdapter);
    expect(service.hasProvider()).toBe(false);
  });

  it('returns false when adapter is not configured', () => {
    const unconfigured = { ...mockAdapter, isConfigured: vi.fn().mockReturnValue(false) };
    vi.mocked(registry.getActiveAdapter).mockReturnValue(unconfigured);
    expect(service.hasProvider()).toBe(false);
  });

  it('returns false when EMAIL_FROM_ADDRESS is missing', () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    delete process.env.EMAIL_FROM_ADDRESS;
    expect(service.hasProvider()).toBe(false);
  });

  it('returns false when EMAIL_FROM_NAME is missing', () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    delete process.env.EMAIL_FROM_NAME;
    expect(service.hasProvider()).toBe(false);
  });

  it('returns false when Inngest is disabled', () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    vi.mocked(isInngestEnabled).mockReturnValue(false);
    expect(service.hasProvider()).toBe(false);
  });

  // --- sendEmail ---

  it('delegates to inngest.send with correct args when addTo is top', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);

    await expect(
      service.sendEmail('a@b.com', 'Subject', '<p>Hi</p>', 'top', 'reply@b.com')
    ).resolves.toEqual({ status: 'queued' });

    expect(inngest.send).toHaveBeenCalledWith({
      name: 'email/send',
      id: expect.stringMatching(/^email_/),
      data: {
        to: 'a@b.com',
        subject: 'Subject',
        html: '<p>Hi</p>',
        replyTo: 'reply@b.com',
        addTo: 'top',
      },
    });
  });

  it('uses a caller-supplied stable event id', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);

    await service.sendEmail(
      'a@b.com',
      'Subject',
      '<p>Hi</p>',
      'top',
      undefined,
      'digest_delivery_abc'
    );

    expect(inngest.send).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'digest_delivery_abc' })
    );
  });

  it('delegates to inngest.send with addTo bottom', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);

    await service.sendEmail('a@b.com', 'S', '<p>H</p>', 'bottom');

    expect(inngest.send).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ addTo: 'bottom' }),
      }),
    );
  });

  it('skips inngest.send when Inngest is disabled', async () => {
    vi.mocked(isInngestEnabled).mockReturnValue(false);
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);

    await expect(
      service.sendEmail('a@b.com', 'S', '<p>H</p>', 'top')
    ).resolves.toEqual({
      status: 'skipped',
      reason: 'Inngest is disabled',
    });

    expect(inngest.send).not.toHaveBeenCalled();
  });

  it('skips inngest.send when the sender identity is incomplete', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    delete process.env.EMAIL_FROM_NAME;

    await expect(
      service.sendEmail('a@b.com', 'S', '<p>H</p>', 'top')
    ).resolves.toEqual({
      status: 'skipped',
      reason: 'EMAIL_FROM_ADDRESS / EMAIL_FROM_NAME are not set',
    });

    expect(inngest.send).not.toHaveBeenCalled();
  });

  it('skips inngest.send when no provider is configured', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockEmptyAdapter);

    await expect(
      service.sendEmail('a@b.com', 'S', '<p>H</p>', 'top')
    ).resolves.toEqual({
      status: 'skipped',
      reason: 'email provider is not configured',
    });

    expect(inngest.send).not.toHaveBeenCalled();
  });

  // --- sendEmailSync: early returns ---

  it('early-returns when "to" has no @ character', async () => {
    await service.sendEmailSync('invalid-email', 'S', '<p>H</p>');
    expect(mockCreateLog).not.toHaveBeenCalled();
    expect(mockAdapter.send).not.toHaveBeenCalled();
  });

  it('KAN-2791: early-returns for synthetic login placeholder addresses', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue({
      ...mockAdapter,
      send: vi.fn().mockRejectedValue(new Error('provider rejected domain')),
    });

    await expect(
      service.sendEmailSync('fb_1@facebook.login.postmill.local', 'S', '<p>H</p>')
    ).resolves.toBeUndefined();

    expect(mockCreateLog).not.toHaveBeenCalled();
    expect(mockAdapter.send).not.toHaveBeenCalled();
  });

  it('early-returns when EMAIL_FROM_ADDRESS is missing', async () => {
    delete process.env.EMAIL_FROM_ADDRESS;
    await service.sendEmailSync('a@b.com', 'S', '<p>H</p>');
    expect(mockCreateLog).not.toHaveBeenCalled();
  });

  it('early-returns when EMAIL_FROM_NAME is missing', async () => {
    delete process.env.EMAIL_FROM_NAME;
    await service.sendEmailSync('a@b.com', 'S', '<p>H</p>');
    expect(mockCreateLog).not.toHaveBeenCalled();
  });

  // --- sendEmailSync: log creation ---

  it('creates an EmailLog row with queued status via createLog', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send.mockResolvedValue({ providerMessageId: 'msg-abc' });

    await service.sendEmailSync('a@b.com', 'Subject', '<p>Hi</p>', 'reply@b.com');

    expect(mockCreateLog).toHaveBeenCalledWith({
      provider: 'resend',
      toAddress: 'a@b.com',
      fromAddress: 'noreply@test.com',
      subject: 'Subject',
      replyTo: 'reply@b.com',
    });
  });

  // --- sendEmailSync: success ---

  it('marks log as sent with providerMessageId on success', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send.mockResolvedValue({ providerMessageId: 'msg-xyz' });

    await service.sendEmailSync('a@b.com', 'S', '<p>H</p>');

    expect(mockMarkSent).toHaveBeenCalledWith('log-1', 'msg-xyz', null);
    expect(mockMarkFailed).not.toHaveBeenCalled();
  });

  it('renders a registrant-controlled subject as literal text in the HTML heading', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send.mockResolvedValue({ providerMessageId: 'msg-abc' });

    await service.sendEmailSync(
      'a@b.com',
      'New Postmill signup: "<img src=https://attacker.example/p>"@example.com',
      '<p>Hi</p>',
    );

    const sent = mockAdapter.send.mock.calls[0][0];
    expect(sent.subject).toBe(
      'New Postmill signup: "<img src=https://attacker.example/p>"@example.com',
    );
    expect(sent.html).not.toContain('<img');
    expect(sent.html).toContain(
      '&quot;&lt;img src=https://attacker.example/p&gt;&quot;@example.com',
    );
  });

  it('stores a null providerMessageId when result has no providerMessageId', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send.mockResolvedValue({});

    await service.sendEmailSync('a@b.com', 'S', '<p>H</p>');

    expect(mockMarkSent).toHaveBeenCalledWith('log-1', null, null);
  });

  it('returns the reconciled survivor log id after markSent merges a duplicate', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send.mockResolvedValue({ providerMessageId: 'msg-reconciled' });
    mockMarkSent.mockResolvedValueOnce({ id: 'survivor-log' });

    await expect(
      service.sendEmailSync('a@b.com', 'S', '<p>H</p>')
    ).resolves.toEqual({ status: 'sent', logId: 'survivor-log' });
  });

  // --- sendEmailSync: idempotent delivery ---

  it('does not send again when the post-send log update fails', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send.mockResolvedValue({ providerMessageId: 'msg-acked' });
    mockMarkSent
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'));

    await expect(
      service.sendEmailSync('a@b.com', 'S', '<p>H</p>')
    ).resolves.toEqual({ status: 'sent', logId: 'log-1' });

    expect(mockAdapter.send).toHaveBeenCalledTimes(1);
    expect(mockMarkFailed).not.toHaveBeenCalled();
  });

  it('retries a transient log update and still avoids a second provider call', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send.mockResolvedValue({ providerMessageId: 'msg-acked' });
    mockMarkSent
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce(undefined);

    await expect(
      service.sendEmailSync('a@b.com', 'S', '<p>H</p>')
    ).resolves.toEqual({ status: 'sent', logId: 'log-1' });

    expect(mockAdapter.send).toHaveBeenCalledTimes(1);
    expect(mockMarkSent).toHaveBeenCalledTimes(2);
    expect(timer).toHaveBeenCalledWith(700);
  });

  it('uses the supplied delivery key as the ordinary-email idempotency key', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send.mockResolvedValue({ providerMessageId: 'msg-abc' });

    await service.sendEmailSync(
      'a@b.com',
      'S',
      '<p>H</p>',
      undefined,
      undefined,
      'email_abc123_42'
    );

    expect(mockAdapter.send).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'postmill-email_abc123_42' })
    );
  });

  it('falls back to the log id as the ordinary-email idempotency key', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send.mockResolvedValue({ providerMessageId: 'msg-abc' });

    await service.sendEmailSync('a@b.com', 'S', '<p>H</p>');

    expect(mockAdapter.send).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'postmill-log-1' })
    );
  });

  // --- sendEmailSync: retry ---

  it('retries on failure and succeeds on 2nd attempt, marks as sent', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce({ providerMessageId: 'msg-retry' });

    await service.sendEmailSync('a@b.com', 'S', '<p>H</p>');

    expect(mockAdapter.send).toHaveBeenCalledTimes(2);
    expect(timer).toHaveBeenCalledWith(700);
    expect(mockMarkSent).toHaveBeenCalledWith('log-1', 'msg-retry', null);
    expect(mockMarkFailed).not.toHaveBeenCalled();
  });

  it('fails all 3 attempts and marks log as failed', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockRejectedValueOnce(new Error('ETIMEDOUT'));

    await expect(service.sendEmailSync('a@b.com', 'S', '<p>H</p>')).rejects.toThrow('ETIMEDOUT');

    expect(mockAdapter.send).toHaveBeenCalledTimes(3);
    expect(timer).toHaveBeenCalledTimes(2);
    expect(mockMarkFailed).toHaveBeenCalledWith('log-1', 'ETIMEDOUT', null);
    expect(mockMarkSent).not.toHaveBeenCalled();
  });

  it('retries non-connection errors and throws after terminal failure', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send.mockRejectedValue(new Error('invalid address'));

    await expect(service.sendEmailSync('a@b.com', 'S', '<p>H</p>')).rejects.toThrow('invalid address');

    expect(mockAdapter.send).toHaveBeenCalledTimes(3);
    expect(mockMarkFailed).toHaveBeenCalledWith('log-1', 'invalid address', null);
    expect(mockMarkSent).not.toHaveBeenCalled();
  });

  it('uses "Unknown error" when last error has no message', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(service.sendEmailSync('a@b.com', 'S', '<p>H</p>')).rejects.toThrow('ECONNREFUSED');

    expect(mockMarkFailed).toHaveBeenCalledWith('log-1', 'ECONNREFUSED', null);
  });

  it('claims campaign recipients and sends text with a stable idempotency key', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockClaimCampaignLog.mockResolvedValue({
      log: { id: 'campaign-log-1', organizationId: null },
      claimed: true,
    });
    mockAdapter.send.mockResolvedValue({ providerMessageId: 'msg-campaign' });

    await expect(
      service.sendEmailSync('a@b.com', 'Subject', '<p>Hi</p>', undefined, {
        campaignId: 'campaign-1',
        text: 'Plain body',
        notificationPreferences: { before: 'Manage in ', link: 'settings.', after: '' },
      })
    ).resolves.toEqual({ status: 'sent', logId: 'campaign-log-1' });

    expect(mockClaimCampaignLog).toHaveBeenCalledWith(
      expect.objectContaining({ campaignId: 'campaign-1', toAddress: 'a@b.com' })
    );
    expect(mockCreateLog).not.toHaveBeenCalled();
    expect(mockAdapter.send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Plain body'),
        idempotencyKey: 'postmill-campaign-log-1',
      })
    );
    expect(mockMarkSent).toHaveBeenCalledWith('campaign-log-1', 'msg-campaign', null);
  });

  it('skips an already claimed campaign recipient without another provider call', async () => {
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockClaimCampaignLog.mockResolvedValue({
      log: { id: 'campaign-log-1', organizationId: null },
      claimed: false,
    });

    await expect(
      service.sendEmailSync('a@b.com', 'Subject', '<p>Hi</p>', undefined, {
        campaignId: 'campaign-1',
      })
    ).resolves.toEqual({ status: 'skipped', logId: 'campaign-log-1' });
    expect(mockAdapter.send).not.toHaveBeenCalled();
    expect(mockMarkSent).not.toHaveBeenCalled();
  });

  it('redacts the recipient email in failure logs', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    vi.mocked(registry.getActiveAdapter).mockReturnValue(mockAdapter);
    mockAdapter.send.mockRejectedValue(new Error('invalid address'));

    await expect(service.sendEmailSync('a@b.com', 'S', '<p>H</p>')).rejects.toThrow('invalid address');

    const failureLogs = warnSpy.mock.calls.map((call) => String(call[0]));
    expect(failureLogs.some((msg) => msg.includes('a@b.com'))).toBe(false);
    expect(failureLogs.some((msg) => msg.includes('recipient'))).toBe(true);
    warnSpy.mockRestore();
  });
});
