import { execSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createTestDatabase,
  getTestPrisma,
} from '@postmill-ai/nestjs-libraries/testing/test-db';

const PKG_ROOT = path.resolve(__dirname, '../../../..');

describe('User provider identity unique index (integration)', () => {
  it('allows multiple blank provider ids but rejects duplicate real identities', async () => {
    const { url, drop } = await createTestDatabase(
      '_user_provider_identity',
      { pushSchema: false },
    );
    const prisma = getTestPrisma(url);

    try {
      execSync(
        'pnpm exec prisma migrate deploy --schema src/database/prisma/schema.prisma',
        {
          cwd: PKG_ROOT,
          env: { ...process.env, DATABASE_URL: url },
          stdio: 'inherit',
        },
      );

      const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

      // Two LOCAL registrations written by a pre-v2 binary (or leftovers from
      // before the reconciliation) both store providerId = ''. The partial
      // unique index must let them coexist instead of failing P2002.
      const firstBlank = await prisma.user.create({
        data: {
          email: `blank-1-${suffix}@example.com`,
          providerName: 'LOCAL',
          providerId: '',
        },
      });
      const secondBlank = await prisma.user.create({
        data: {
          email: `blank-2-${suffix}@example.com`,
          providerName: 'LOCAL',
          providerId: '',
        },
      });
      expect(secondBlank.id).not.toBe(firstBlank.id);

      // A real provider subject stays unique per provider.
      const providerId = `provider-subject-${suffix}`;
      const firstIdentity = await prisma.user.create({
        data: {
          email: `identity-1-${suffix}@example.com`,
          providerName: 'APPLE',
          providerId,
        },
      });
      expect(firstIdentity.providerId).toBe(providerId);

      await expect(
        prisma.user.create({
          data: {
            email: `identity-2-${suffix}@example.com`,
            providerName: 'APPLE',
            providerId,
          },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });

      // The same subject id on another provider is independent.
      const otherProvider = await prisma.user.create({
        data: {
          email: `identity-3-${suffix}@example.com`,
          providerName: 'GOOGLE',
          providerId,
        },
      });
      expect(otherProvider.providerId).toBe(providerId);
    } finally {
      await prisma.$disconnect();
      await drop();
    }
  }, 120_000);
});
