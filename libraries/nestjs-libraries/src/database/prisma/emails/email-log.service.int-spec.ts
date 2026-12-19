import { inject, vi } from 'vitest';
import type { EmailLog, PrismaClient } from '@prisma/client';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { EmailLogRepository } from './email-log.repository';
import { EmailLogService } from './email-log.service';

// Reproduces the interleaving the app-level rank check cannot see: both webhook
// requests read the same stale row, but the repository's guarded UPDATE decides
// which write may commit. The terminal-negative invariant must survive a
// delivered/opened event whose in-memory snapshot predates a bounce/complaint.
describe('EmailLogService webhook concurrency (integration)', () => {
  const provider = 'kan-1132-test';
  let prisma: PrismaClient;
  let repository: EmailLogRepository;
  let service: EmailLogService;

  beforeEach(() => {
    prisma = getTestPrisma(inject('dbUrl'));
    repository = new EmailLogRepository(
      new PrismaRepository<'emailLog'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    service = new EmailLogService(repository);
  });

  afterEach(async () => {
    await prisma.emailLog.deleteMany({ where: { provider } });
    await prisma.$disconnect();
  });

  async function createSentRow(messageId: string) {
    return prisma.emailLog.create({
      data: {
        provider,
        toAddress: 'concurrency@example.com',
        fromAddress: 'sender@example.com',
        subject: 'concurrency test',
        providerMessageId: messageId,
        status: 'sent',
      },
    });
  }

  function staleSentReads(row: EmailLog) {
    // Both requests observe the same pre-race `sent` snapshot.
    return vi.spyOn(repository, 'findByMessageId').mockResolvedValue({
      ...row,
      status: 'sent',
    });
  }

  it('keeps a committed bounce when a delivered event read the same sent row concurrently', async () => {
    const messageId = `bounce-${Date.now()}`;
    const created = await createSentRow(messageId);
    staleSentReads(created);

    await Promise.all([
      service.applyWebhookEvent(provider, {
        providerMessageId: messageId,
        status: 'bounced',
        occurredAt: new Date('2024-06-15T10:00:00Z'),
      }),
      service.applyWebhookEvent(provider, {
        providerMessageId: messageId,
        status: 'delivered',
        occurredAt: new Date('2024-06-15T10:00:01Z'),
      }),
    ]);

    const row = await prisma.emailLog.findFirst({
      where: { provider, providerMessageId: messageId },
    });
    expect(row?.status).toBe('bounced');
  });

  it('keeps a committed complaint when a delivered event read the same sent row', async () => {
    const messageId = `complaint-${Date.now()}`;
    const created = await createSentRow(messageId);
    await prisma.emailLog.update({
      where: { id: created.id },
      data: { status: 'complained' },
    });
    // Simulate the delayed webhook having read `sent` before the complaint landed.
    staleSentReads(created);

    await service.applyWebhookEvent(provider, {
      providerMessageId: messageId,
      status: 'delivered',
      occurredAt: new Date('2024-06-15T10:00:00Z'),
    });

    const row = await prisma.emailLog.findUnique({ where: { id: created.id } });
    expect(row?.status).toBe('complained');
  });

  it('keeps the higher-precedence nonterminal result when opened and delivered race from the same sent row', async () => {
    const messageId = `precedence-${Date.now()}`;
    const created = await createSentRow(messageId);
    staleSentReads(created);

    await Promise.all([
      service.applyWebhookEvent(provider, {
        providerMessageId: messageId,
        status: 'delivered',
        occurredAt: new Date('2024-06-15T10:00:00Z'),
      }),
      service.applyWebhookEvent(provider, {
        providerMessageId: messageId,
        status: 'opened',
        occurredAt: new Date('2024-06-15T10:00:01Z'),
      }),
    ]);

    const row = await prisma.emailLog.findFirst({
      where: { provider, providerMessageId: messageId },
    });
    expect(row?.status).toBe('opened');
  });

  it('creates a single row when two first webhooks race for an unknown message id', async () => {
    const messageId = `missing-race-${Date.now()}`;
    const originalFind = repository.findByMessageId.bind(repository);
    let initialLookups = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    // Hold both requests at the initial lookup so both observe no row before
    // either attempts the insert, reproducing the missing-row race.
    vi.spyOn(repository, 'findByMessageId').mockImplementation(async (...args) => {
      if (initialLookups < 2) {
        initialLookups++;
        if (initialLookups === 2) releaseBarrier();
        await barrier;
        return null;
      }
      return originalFind(...args);
    });

    await Promise.all([
      service.applyWebhookEvent(provider, {
        providerMessageId: messageId,
        recipient: 'race@example.com',
        status: 'delivered',
        occurredAt: new Date('2024-06-15T10:00:00Z'),
      }),
      service.applyWebhookEvent(provider, {
        providerMessageId: messageId,
        recipient: 'race@example.com',
        status: 'opened',
        occurredAt: new Date('2024-06-15T10:00:01Z'),
      }),
    ]);

    const rows = await prisma.emailLog.findMany({
      where: { provider, providerMessageId: messageId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('opened');
    expect(rows[0].toAddress).toBe('race@example.com');
  });

  it('keeps rows for different recipients sharing a provider message id distinct', async () => {
    const messageId = `shared-recipient-${Date.now()}`;

    await Promise.all([
      service.applyWebhookEvent(provider, {
        providerMessageId: messageId,
        recipient: 'first@example.com',
        status: 'delivered',
        occurredAt: new Date('2024-06-15T10:00:00Z'),
      }),
      service.applyWebhookEvent(provider, {
        providerMessageId: messageId,
        recipient: 'second@example.com',
        status: 'bounced',
        occurredAt: new Date('2024-06-15T10:00:01Z'),
      }),
    ]);

    const rows = await prisma.emailLog.findMany({
      where: { provider, providerMessageId: messageId },
      orderBy: { toAddress: 'asc' },
    });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => [row.toAddress, row.status])).toEqual([
      ['first@example.com', 'delivered'],
      ['second@example.com', 'bounced'],
    ]);
  });

  it('reconciles a webhook-created placeholder when markSent records the provider id', async () => {
    const messageId = `webhook-first-${Date.now()}`;
    const toAddress = 'webhook-first@example.com';
    const campaignId = `campaign-${Date.now()}`;
    const organizationId = `org-${Date.now()}`;
    const deliveredAt = new Date('2024-06-15T10:00:00Z');
    const sentAt = new Date('2024-06-15T09:59:00Z');
    const queued = await prisma.emailLog.create({
      data: {
        provider,
        toAddress,
        fromAddress: 'sender@example.com',
        subject: 'Campaign subject',
        replyTo: 'reply@example.com',
        status: 'queued',
        organizationId,
        campaignId,
        sentAt,
      },
    });

    await service.applyWebhookEvent(provider, {
      providerMessageId: messageId,
      recipient: toAddress,
      status: 'delivered',
      occurredAt: deliveredAt,
    });

    const marked = await service.markSent(queued.id, messageId, organizationId);

    const rows = await prisma.emailLog.findMany({
      where: { provider, providerMessageId: messageId, toAddress },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: marked.id,
      status: 'delivered',
      campaignId,
      organizationId,
      replyTo: 'reply@example.com',
      fromAddress: 'sender@example.com',
      subject: 'Campaign subject',
      deliveredAt,
      sentAt,
    });
    expect(await prisma.emailLog.findUnique({ where: { id: queued.id } })).toBeNull();
  });

  it('preserves a terminal-negative webhook status while merging send metadata', async () => {
    const messageId = `webhook-bounced-first-${Date.now()}`;
    const toAddress = 'webhook-bounced@example.com';
    const campaignId = `campaign-${Date.now()}`;
    const organizationId = `org-${Date.now()}`;
    const queued = await prisma.emailLog.create({
      data: {
        provider,
        toAddress,
        fromAddress: 'sender@example.com',
        subject: 'Bounced campaign subject',
        status: 'queued',
        organizationId,
        campaignId,
      },
    });

    await service.applyWebhookEvent(provider, {
      providerMessageId: messageId,
      recipient: toAddress,
      status: 'bounced',
      occurredAt: new Date('2024-06-15T10:00:00Z'),
    });

    await service.markSent(queued.id, messageId, organizationId);

    const rows = await prisma.emailLog.findMany({
      where: { provider, providerMessageId: messageId, toAddress },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'bounced',
      campaignId,
      organizationId,
      fromAddress: 'sender@example.com',
      subject: 'Bounced campaign subject',
    });
    expect(await prisma.emailLog.findUnique({ where: { id: queued.id } })).toBeNull();
  });

  it('keeps repeated sends to one recipient sent when the provider returns no message id', async () => {
    const toAddress = 'no-provider-id@example.com';
    const first = await prisma.emailLog.create({
      data: {
        provider,
        toAddress,
        fromAddress: 'sender@example.com',
        subject: 'First send',
        status: 'queued',
      },
    });
    const second = await prisma.emailLog.create({
      data: {
        provider,
        toAddress,
        fromAddress: 'sender@example.com',
        subject: 'Second send',
        status: 'queued',
      },
    });

    await service.markSent(first.id, null, null);
    await service.markSent(second.id, null, null);

    const rows = await prisma.emailLog.findMany({
      where: { id: { in: [first.id, second.id] } },
      orderBy: { id: 'asc' },
    });
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === 'sent')).toBe(true);
    expect(rows.every((row) => row.providerMessageId === null)).toBe(true);
  });
});
