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
    repository = new EmailLogRepository(
      {
        model: { emailLog: { create, findFirst, findUnique, groupBy, updateMany } },
      } as any,
      { model: { $transaction: vi.fn() } } as any,
    );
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
    repository = new EmailLogRepository(
      {
        model: { emailLog: { create, findFirst } },
      } as any,
      { model: { $transaction: vi.fn() } } as any,
    );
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

describe('EmailLogRepository markSent delivery reconciliation', () => {
  const update = vi.fn();
  const txFindFirst = vi.fn();
  const txFindUnique = vi.fn();
  const txDelete = vi.fn();
  const txUpdate = vi.fn();
  const txQueryRaw = vi.fn();
  const transaction = vi.fn(async (callback: (tx: any) => unknown) =>
    callback({
      $queryRaw: txQueryRaw,
      emailLog: {
        findFirst: txFindFirst,
        findUnique: txFindUnique,
        delete: txDelete,
        update: txUpdate,
      },
    }),
  );
  let repository: EmailLogRepository;

  const sendRow = {
    id: 'send-1',
    provider: 'resend',
    providerMessageId: null,
    toAddress: 'recipient@example.com',
    fromAddress: 'sender@example.com',
    subject: 'Campaign subject',
    replyTo: 'reply@example.com',
    campaignId: 'campaign-1',
    organizationId: 'org-1',
    status: 'queued',
    error: null,
    deliveredAt: null,
    sentAt: new Date('2026-01-01T00:00:00Z'),
  };
  const survivor = {
    ...sendRow,
    id: 'webhook-1',
    providerMessageId: 'msg-1',
    fromAddress: 'unknown',
    subject: '(webhook event)',
    replyTo: null,
    campaignId: null,
    organizationId: null,
    status: 'delivered',
    deliveredAt: new Date('2026-01-02T00:00:00Z'),
    sentAt: new Date('2026-01-02T00:00:01Z'),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    repository = new EmailLogRepository(
      { model: { emailLog: { update } } } as any,
      { model: { $transaction: transaction } } as any,
    );
  });

  it('updates a null providerMessageId without reconciliation', async () => {
    const marked = { ...sendRow, status: 'sent', providerMessageId: null };
    update.mockResolvedValue(marked);
    await expect(repository.updateById('send-1', 'org-1', {
      status: 'sent',
      providerMessageId: null,
    })).resolves.toBe(marked);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('merges a send row onto the webhook survivor after a delivery-identity P2002', async () => {
    update.mockRejectedValue({ code: 'P2002' });
    txFindFirst
      .mockResolvedValueOnce({
        id: sendRow.id,
        provider: sendRow.provider,
        toAddress: sendRow.toAddress,
      })
      .mockResolvedValueOnce(sendRow);
    txFindUnique
      .mockResolvedValueOnce({ id: survivor.id })
      .mockResolvedValueOnce(survivor);
    txDelete.mockResolvedValue(sendRow);
    txUpdate.mockImplementation(async ({ data }) => ({ ...survivor, ...data }));

    const result = await repository.updateById('send-1', 'org-1', {
      status: 'sent',
      providerMessageId: 'msg-1',
    });

    expect(result).toMatchObject({
      id: 'webhook-1',
      status: 'delivered',
      campaignId: 'campaign-1',
      organizationId: 'org-1',
      replyTo: 'reply@example.com',
      fromAddress: 'sender@example.com',
      subject: 'Campaign subject',
      deliveredAt: survivor.deliveredAt,
      sentAt: sendRow.sentAt,
    });
    expect(txQueryRaw).toHaveBeenCalledTimes(1);
    expect(txDelete).toHaveBeenCalledWith({ where: { id: 'send-1' } });
  });

  it('rethrows non-P2002 update failures', async () => {
    update.mockRejectedValue(new Error('database unavailable'));
    await expect(repository.updateById('send-1', 'org-1', {
      status: 'sent',
      providerMessageId: 'msg-1',
    })).rejects.toThrow('database unavailable');
    expect(transaction).not.toHaveBeenCalled();
  });
});
