import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EmailLogRepository } from './email-log.repository';

describe('EmailLogRepository campaign claims', () => {
  const create = vi.fn();
  const findUnique = vi.fn();
  const findFirst = vi.fn();
  const groupBy = vi.fn();
  const updateMany = vi.fn();
  let repository: EmailLogRepository;
  const data = {
    provider: 'resend',
    toAddress: 'owner@example.com',
    fromAddress: 'hello@postmill.ai',
    subject: 'Subject',
    campaignId: 'campaign-1',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    repository = new EmailLogRepository({
      model: { emailLog: { create, findFirst, findUnique, groupBy, updateMany } },
    } as any);
  });

  it('atomically creates the first recipient claim', async () => {
    create.mockResolvedValue({ id: 'log-1' });
    await expect(repository.claimCampaignLog(data)).resolves.toEqual({
      log: { id: 'log-1' },
      claimed: true,
    });
    expect(create).toHaveBeenCalledWith({ data });
  });

  it('returns the existing recipient after a unique-key collision', async () => {
    create.mockRejectedValue({ code: 'P2002' });
    findUnique.mockResolvedValue({ id: 'existing-log', status: 'sent' });
    await expect(repository.claimCampaignLog(data)).resolves.toEqual({
      log: { id: 'existing-log', status: 'sent' },
      claimed: false,
    });
    expect(findUnique).toHaveBeenCalledWith({
      where: {
        campaignId_toAddress: {
          campaignId: 'campaign-1',
          toAddress: 'owner@example.com',
        },
      },
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('re-claims a failed recipient with the same log id', async () => {
    create.mockRejectedValue({ code: 'P2002' });
    findUnique.mockResolvedValue({ id: 'existing-log', status: 'failed', error: '429' });
    updateMany.mockResolvedValue({ count: 1 });
    await expect(repository.claimCampaignLog(data)).resolves.toEqual({
      log: { id: 'existing-log', status: 'queued', error: null },
      claimed: true,
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'existing-log', status: 'failed' },
      data: { status: 'queued', error: null },
    });
  });

  it('skips a failed recipient when another process claims it first', async () => {
    create.mockRejectedValue({ code: 'P2002' });
    findUnique.mockResolvedValue({ id: 'existing-log', status: 'failed', error: '429' });
    updateMany.mockResolvedValue({ count: 0 });
    await expect(repository.claimCampaignLog(data)).resolves.toEqual({
      log: { id: 'existing-log', status: 'failed', error: '429' },
      claimed: false,
    });
  });

  it('does not hide non-unique database failures', async () => {
    create.mockRejectedValue(new Error('database unavailable'));
    await expect(repository.claimCampaignLog(data)).rejects.toThrow('database unavailable');
    expect(findUnique).not.toHaveBeenCalled();
  });
});

describe('EmailLogRepository webhook delivery identity', () => {
  const create = vi.fn();
  const findFirst = vi.fn();
  let repository: EmailLogRepository;
  const data = {
    provider: 'mailgun',
    toAddress: 'recipient@example.com',
    fromAddress: 'unknown',
    subject: '(webhook event)',
    providerMessageId: 'shared-message-id',
    status: 'sent',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    repository = new EmailLogRepository({
      model: { emailLog: { create, findFirst } },
    } as any);
  });

  it('looks up by provider, message id, and recipient', async () => {
    findFirst.mockResolvedValue({ id: 'log-1' });
    await repository.findByMessageId('mailgun', 'shared-message-id', 'recipient@example.com');
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        provider: 'mailgun',
        providerMessageId: 'shared-message-id',
        toAddress: 'recipient@example.com',
      },
    });
  });

  it('creates a placeholder row when no concurrent webhook won the race', async () => {
    create.mockResolvedValue({ id: 'log-1' });
    await expect(repository.createWebhookLog(data)).resolves.toEqual({
      log: { id: 'log-1' },
      created: true,
    });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('rereads the winning row after a unique-identity collision', async () => {
    create.mockRejectedValue({ code: 'P2002' });
    findFirst.mockResolvedValue({ id: 'existing-log', status: 'sent' });
    await expect(repository.createWebhookLog(data)).resolves.toEqual({
      log: { id: 'existing-log', status: 'sent' },
      created: false,
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        provider: 'mailgun',
        providerMessageId: 'shared-message-id',
        toAddress: 'recipient@example.com',
      },
    });
  });

  it('rethrows the collision when the winning row cannot be read', async () => {
    const error = { code: 'P2002' };
    create.mockRejectedValue(error);
    findFirst.mockResolvedValue(null);
    await expect(repository.createWebhookLog(data)).rejects.toBe(error);
  });

  it('does not hide non-unique database failures', async () => {
    create.mockRejectedValue(new Error('database unavailable'));
    await expect(repository.createWebhookLog(data)).rejects.toThrow('database unavailable');
    expect(findFirst).not.toHaveBeenCalled();
  });
});
