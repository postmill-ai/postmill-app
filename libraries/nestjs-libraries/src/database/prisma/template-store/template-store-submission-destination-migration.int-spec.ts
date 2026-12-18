import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import {
  createTestDatabase,
  getTestPrisma,
} from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  type PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { TemplateStoreRepository } from './template-store.repository';
import { TemplateStoreSubmissionService } from './template-store-submission.service';

const MIGRATION_SQL = readFileSync(
  path.join(
    __dirname,
    '../migrations/20261212120003_template_store_submission_destination/migration.sql',
  ),
  'utf8',
);

async function applyMigration(prisma: PrismaClient) {
  // Strip `--` line comments first: they may contain semicolons.
  const statements = MIGRATION_SQL.replace(/--.*$/gm, '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const statement of statements) {
    await prisma.$executeRawUnsafe(statement);
  }
}

function makeService(prisma: PrismaClient) {
  const asService = prisma as unknown as PrismaService;
  const repository = new TemplateStoreRepository(
    new PrismaRepository<'templateStoreRegistration'>(asService),
    new PrismaRepository<'templateStorePairing'>(asService),
    new PrismaRepository<'templateStoreSubmission'>(asService),
  );
  const store = {
    request: vi.fn(async () => {
      throw new Error('unexpected outbound store request');
    }),
    storeOrigin: vi.fn(() => 'https://templates.postmill.ai'),
  };
  const service = new TemplateStoreSubmissionService(
    repository,
    store as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { service, store };
}

describe('Template Store submission destination migration (integration)', () => {
  it('leaves re-paired legacy submissions unbound and refuses upload and enrichment through the new seller', async () => {
    const { url, drop } = await createTestDatabase('-template-destination');
    const prisma = getTestPrisma(url);
    try {
      // The harness pushes the post-migration schema; recreate the pre-fix
      // shape so the committed migration itself runs over populated rows.
      await prisma.$executeRawUnsafe(
        'ALTER TABLE "TemplateStoreSubmission" DROP COLUMN "storeOrigin", DROP COLUMN "storeAccountId"',
      );

      const org = await prisma.organization.create({ data: { name: 'Re-paired seller' } });
      const pairingValues = {
        organizationId: org.id,
        storeOrigin: 'https://templates.postmill.ai',
        storeAccountId: 'seller-a',
        storeAccountName: 'Seller A',
        scopes: 'profile:read templates:publish',
        accessTokenEnc: 'v2:access',
        refreshTokenEnc: 'v2:refresh',
        accessTokenExpiresAt: new Date(Date.now() + 3600_000),
      };
      await prisma.templateStorePairing.create({ data: pairingValues });

      const insertLegacySubmission = async (id: string, extra: {
        status: string;
        storeTemplateId?: string;
      }) => {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "TemplateStoreSubmission"
            ("id", "organizationId", "submittedByUserId", "sourceName", "sourceDoc",
             "metadataJson", "sellerAgreementVersion", "idempotencyKey", "mode",
             "status", "storeTemplateId", "updatedAt")
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, NOW())`,
          id,
          org.id,
          'user-1',
          'Launch',
          JSON.stringify({ version: 17, mode: 'image', outputs: [] }),
          JSON.stringify({ name: 'Launch' }),
          'agreement-1',
          `idempotency-${id}`,
          'image',
          extra.status,
          extra.storeTemplateId ?? null,
        );
      };
      await insertLegacySubmission('legacy-upload', { status: 'uncertain' });
      await insertLegacySubmission('legacy-accepted', {
        status: 'live',
        storeTemplateId: 'store-template-1',
      });

      // Seller A owned the submissions when they were created; the organization
      // had already re-paired to seller B before the migration ran.
      await prisma.templateStorePairing.update({
        where: { organizationId: org.id },
        data: { storeAccountId: 'seller-b', storeAccountName: 'Seller B' },
      });

      await applyMigration(prisma);

      const rows = await prisma.$queryRaw<Array<{
        id: string;
        storeOrigin: string | null;
        storeAccountId: string | null;
      }>>`SELECT "id", "storeOrigin", "storeAccountId" FROM "TemplateStoreSubmission" ORDER BY "id"`;
      expect(rows).toEqual([
        { id: 'legacy-accepted', storeOrigin: null, storeAccountId: null },
        { id: 'legacy-upload', storeOrigin: null, storeAccountId: null },
      ]);

      const { service, store } = makeService(prisma);
      const asOrg = { id: org.id } as any;

      await expect(service.retry(asOrg, 'legacy-upload')).rejects.toMatchObject({
        response: { error: 'destination_mismatch' },
      });
      const upload = await prisma.templateStoreSubmission.findUniqueOrThrow({
        where: { id: 'legacy-upload' },
      });
      expect(upload.status).toBe('uncertain');
      expect(upload.errorCode).toBe('destination_mismatch');

      const accepted = await service.get(asOrg, 'legacy-accepted');
      expect(accepted.destinationMismatch).toBe(true);
      expect(accepted.destinationUnbound).toBe(true);
      const acceptedRow = await prisma.templateStoreSubmission.findUniqueOrThrow({
        where: { id: 'legacy-accepted' },
      });
      expect(acceptedRow.status).toBe('live');
      expect(store.request).not.toHaveBeenCalled();
    } finally {
      await prisma.$disconnect();
      await drop();
    }
  }, 120_000);
});
