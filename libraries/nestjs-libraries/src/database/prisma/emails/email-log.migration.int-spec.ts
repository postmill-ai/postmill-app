import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import {
  createTestDatabase,
  getTestPrisma,
} from '@postmill-ai/nestjs-libraries/testing/test-db';

const DATA_MIGRATION_SQL = readFileSync(
  path.join(
    __dirname,
    '../migrations/20261218140000_email_log_delivery_identity/migration.sql',
  ),
  'utf8',
);
const UNIQUE_INDEX_SQL = readFileSync(
  path.join(
    __dirname,
    '../migrations/20261218150000_email_log_delivery_identity_unique_idx/migration.sql',
  ),
  'utf8',
)
  .replace(/--.*$/gm, '')
  .trim()
  .replace(/;$/, '');
const DROP_OLD_INDEX_SQL = readFileSync(
  path.join(
    __dirname,
    '../migrations/20261218234000_email_log_provider_message_idx_drop/migration.sql',
  ),
  'utf8',
)
  .replace(/--.*$/gm, '')
  .trim()
  .replace(/;$/, '');

async function applyMigration(prisma: PrismaClient) {
  const statements = DATA_MIGRATION_SQL.replace(/--.*$/gm, '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  await prisma.$transaction(async (tx: any) => {
    for (const statement of statements) {
      if (/^select\b/i.test(statement)) {
        await tx.$queryRawUnsafe(statement);
      } else {
        await tx.$executeRawUnsafe(statement);
      }
    }
  });
  // The unique constraint is attached outside the data-cleanup transaction;
  // the index-drop migration is a single-statement CONCURRENTLY operation and
  // cannot run inside a transaction block.
  await prisma.$executeRawUnsafe(UNIQUE_INDEX_SQL);
  await prisma.$executeRawUnsafe(DROP_OLD_INDEX_SQL);
}

async function restorePreMigrationIndexes(prisma: PrismaClient) {
  await prisma.$executeRawUnsafe(
    'DROP INDEX "EmailLog_provider_providerMessageId_toAddress_key"',
  );
  await prisma.$executeRawUnsafe(
    'CREATE INDEX "EmailLog_provider_providerMessageId_idx" ON "EmailLog"("provider", "providerMessageId")',
  );
}

describe('EmailLog delivery identity migration (integration)', () => {
  it('merges send-path metadata onto a higher-status webhook survivor before deleting duplicates', async () => {
    const { url, drop } = await createTestDatabase('_email_log_migration_merge');
    const prisma = getTestPrisma(url);

    try {
      await restorePreMigrationIndexes(prisma);
      const org = await prisma.organization.create({ data: { name: 'Email migration org' } });
      const toAddress = 'migration@example.com';
      const messageId = 'migration-message-1';
      const deliveredAt = new Date('2026-01-02T00:00:00Z');
      const sentAt = new Date('2026-01-01T00:00:00Z');

      const sendRow = await prisma.emailLog.create({
        data: {
          provider: 'resend',
          toAddress,
          fromAddress: 'sender@example.com',
          subject: 'Real campaign subject',
          replyTo: 'reply@example.com',
          providerMessageId: messageId,
          status: 'sent',
          organizationId: org.id,
          campaignId: 'migration-campaign',
          sentAt,
        },
      });
      const webhookRow = await prisma.emailLog.create({
        data: {
          provider: 'resend',
          toAddress,
          fromAddress: 'unknown',
          subject: '(webhook event)',
          providerMessageId: messageId,
          status: 'delivered',
          deliveredAt,
          sentAt: new Date('2026-01-02T00:00:01Z'),
        },
      });

      await applyMigration(prisma);

      const rows = await prisma.emailLog.findMany({
        where: { provider: 'resend', providerMessageId: messageId, toAddress },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: webhookRow.id,
        status: 'delivered',
        organizationId: org.id,
        campaignId: 'migration-campaign',
        fromAddress: 'sender@example.com',
        subject: 'Real campaign subject',
        replyTo: 'reply@example.com',
        deliveredAt,
        sentAt,
      });
      expect(sendRow.id).not.toBe(rows[0].id);
      const indexes = await prisma.$queryRaw<Array<{ indexname: string }>>`
        SELECT indexname FROM pg_indexes WHERE tablename = 'EmailLog'`;
      expect(indexes.map((index) => index.indexname)).toContain(
        'EmailLog_provider_providerMessageId_toAddress_key',
      );
      expect(indexes.map((index) => index.indexname)).not.toContain(
        'EmailLog_provider_providerMessageId_idx',
      );
      await expect(
        prisma.emailLog.create({
          data: {
            provider: 'resend',
            toAddress,
            fromAddress: 'sender@example.com',
            subject: 'Duplicate',
            providerMessageId: messageId,
          },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });
    } finally {
      await prisma.$disconnect();
      await drop();
    }
  }, 60_000);

  it('reflects a concurrent duplicate-loser update that commits while the cleanup waits for its row lock', async () => {
    const { url, drop } = await createTestDatabase('_email_log_migration_concurrent');
    const prisma = getTestPrisma(url);
    const concurrent = getTestPrisma(url);

    try {
      await restorePreMigrationIndexes(prisma);
      const toAddress = 'concurrent-migration@example.com';
      const messageId = 'concurrent-migration-message-1';
      const delivered = await prisma.emailLog.create({
        data: {
          provider: 'resend',
          toAddress,
          fromAddress: 'sender@example.com',
          subject: 'Delivered duplicate',
          providerMessageId: messageId,
          status: 'delivered',
          sentAt: new Date('2026-01-01T00:00:00Z'),
        },
      });
      const loser = await prisma.emailLog.create({
        data: {
          provider: 'resend',
          toAddress,
          fromAddress: 'sender@example.com',
          subject: 'Pending duplicate',
          providerMessageId: messageId,
          status: 'sent',
          sentAt: new Date('2026-01-01T00:00:01Z'),
        },
      });

      let updated!: () => void;
      const updateApplied = new Promise<void>((resolve) => {
        updated = resolve;
      });
      let release!: () => void;
      const releaseUpdate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const concurrentTx = concurrent.$transaction(async (tx: any) => {
        await tx.emailLog.update({
          where: { id: loser.id },
          data: { status: 'bounced' },
        });
        updated();
        await releaseUpdate;
      });
      await updateApplied;

      let migrationSettled = false;
      const migration = applyMigration(prisma).finally(() => {
        migrationSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(migrationSettled).toBe(false);

      release();
      await concurrentTx;
      await migration;

      const rows = await prisma.emailLog.findMany({
        where: { provider: 'resend', providerMessageId: messageId, toAddress },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: loser.id, status: 'bounced' });
      expect(rows[0].id).not.toBe(delivered.id);
    } finally {
      await concurrent.$disconnect();
      await prisma.$disconnect();
      await drop();
    }
  }, 60_000);

  it("normalizes legacy Mailgun 'Queued. Thank you.' sentinel rows to NULL", async () => {
    const { url, drop } = await createTestDatabase('_email_log_migration_mailgun');
    const prisma = getTestPrisma(url);

    try {
      await restorePreMigrationIndexes(prisma);
      const toAddress = 'mailgun-sentinel@example.com';
      const first = await prisma.emailLog.create({
        data: {
          provider: 'mailgun',
          toAddress,
          fromAddress: 'sender@example.com',
          subject: 'First legacy Mailgun send',
          providerMessageId: 'Queued. Thank you.',
          status: 'sent',
        },
      });
      const second = await prisma.emailLog.create({
        data: {
          provider: 'mailgun',
          toAddress,
          fromAddress: 'sender@example.com',
          subject: 'Second legacy Mailgun send',
          providerMessageId: 'Queued. Thank you.',
          status: 'sent',
        },
      });

      await applyMigration(prisma);

      const rows = await prisma.emailLog.findMany({
        where: { provider: 'mailgun', toAddress },
        orderBy: { id: 'asc' },
      });
      expect(rows.map((row) => row.id).sort()).toEqual([first.id, second.id].sort());
      expect(rows.every((row) => row.providerMessageId === null)).toBe(true);

      await expect(
        prisma.emailLog.create({
          data: {
            provider: 'mailgun',
            toAddress,
            fromAddress: 'sender@example.com',
            subject: 'New Mailgun send without provider id',
            providerMessageId: null,
          },
        }),
      ).resolves.toMatchObject({ providerMessageId: null });
    } finally {
      await prisma.$disconnect();
      await drop();
    }
  }, 60_000);

  it('normalizes legacy no-id rows to NULL so repeated sends do not collide', async () => {
    const { url, drop } = await createTestDatabase('_email_log_migration_no_id');
    const prisma = getTestPrisma(url);

    try {
      await restorePreMigrationIndexes(prisma);
      const toAddress = 'no-id-migration@example.com';
      const first = await prisma.emailLog.create({
        data: {
          provider: 'resend',
          toAddress,
          fromAddress: 'sender@example.com',
          subject: 'First legacy send',
          providerMessageId: 'no-id',
          status: 'sent',
        },
      });
      const second = await prisma.emailLog.create({
        data: {
          provider: 'resend',
          toAddress,
          fromAddress: 'sender@example.com',
          subject: 'Second legacy send',
          providerMessageId: 'no-id',
          status: 'sent',
        },
      });

      await applyMigration(prisma);

      const rows = await prisma.emailLog.findMany({
        where: { provider: 'resend', toAddress },
        orderBy: { id: 'asc' },
      });
      expect(rows.map((row) => row.id).sort()).toEqual([first.id, second.id].sort());
      expect(rows.every((row) => row.providerMessageId === null)).toBe(true);

      await expect(
        prisma.emailLog.create({
          data: {
            provider: 'resend',
            toAddress,
            fromAddress: 'sender@example.com',
            subject: 'New send without provider id',
            providerMessageId: null,
          },
        }),
      ).resolves.toMatchObject({ providerMessageId: null });
    } finally {
      await prisma.$disconnect();
      await drop();
    }
  }, 60_000);
});
