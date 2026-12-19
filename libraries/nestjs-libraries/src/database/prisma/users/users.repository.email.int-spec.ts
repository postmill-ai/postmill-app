import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { UsersRepository } from './users.repository';

describe('UsersRepository email lookup (integration)', () => {
  it('matches case-insensitively without treating wildcards as patterns', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new UsersRepository(
      new PrismaRepository<'user'>(prisma as unknown as PrismaService),
      new PrismaRepository<'session'>(prisma as unknown as PrismaService),
      new PrismaRepository<'userProfile'>(prisma as unknown as PrismaService),
      new PrismaRepository<'userOrganization'>(
        prisma as unknown as PrismaService,
      ),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const domain = `lookup-${suffix}.example.com`;
    const bob = `bob@${domain}`;
    const abc = `abc@${domain}`;
    const literalWildcards = `a%b_c@${domain}`;

    try {
      await prisma.user.createMany({
        data: [bob, abc, literalWildcards].map((email) => ({
          email,
          providerName: 'LOCAL',
        })),
      });

      // A differently-cased typed address resolves to the stored lowercase row.
      await expect(
        repository.getUserByEmail(bob.toUpperCase()),
      ).resolves.toMatchObject({
        email: bob,
      });

      // LIKE wildcards must be matched literally, not as patterns.
      await expect(
        repository.getUserByEmail(`%@${domain}`),
      ).resolves.toBeNull();
      await expect(
        repository.getUserByEmail(`a_c@${domain}`),
      ).resolves.toBeNull();

      // A real address containing wildcard characters still resolves when cased
      // differently: escaping preserves the literal match in the fallback.
      await expect(
        repository.getUserByEmail(literalWildcards.toUpperCase()),
      ).resolves.toMatchObject({ email: literalWildcards });
    } finally {
      await prisma.user
        .deleteMany({ where: { email: { in: [bob, abc, literalWildcards] } } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
