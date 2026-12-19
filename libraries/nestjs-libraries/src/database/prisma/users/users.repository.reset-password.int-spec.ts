import { inject } from 'vitest';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { UsersRepository } from './users.repository';

describe('UsersRepository.resetPasswordWithToken (integration)', () => {
  it('lets exactly one of two concurrent redemptions update the password and revoke sessions', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const asService = prisma as unknown as PrismaService;
    const repository = new UsersRepository(
      new PrismaRepository<'user'>(asService),
      new PrismaRepository<'session'>(asService),
      new PrismaRepository<'userProfile'>(asService),
      new PrismaRepository<'userOrganization'>(asService),
      new PrismaTransaction(asService)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const user = await prisma.user.create({
      data: {
        email: `reset-${suffix}@example.com`,
        providerName: 'LOCAL',
        password: AuthService.hashPassword('original-password'),
      },
    });
    const sessions = await Promise.all([
      prisma.session.create({
        data: {
          userId: user.id,
          tokenHash: `reset-token-a-${suffix}`,
          expiresAt: new Date(Date.now() + 60_000),
        },
      }),
      prisma.session.create({
        data: {
          userId: user.id,
          tokenHash: `reset-token-b-${suffix}`,
          expiresAt: new Date(Date.now() + 60_000),
        },
      }),
    ]);

    let release!: () => void;
    const start = new Promise<void>((resolve) => {
      release = resolve;
    });
    const redeem = async (password: string) => {
      await start;
      return repository.resetPasswordWithToken(
        user.id,
        user.password as string,
        password
      );
    };

    try {
      const pending = [redeem('winner-password-A'), redeem('winner-password-B')];
      release();
      const results = await Promise.all(pending);

      expect(results.filter(Boolean)).toHaveLength(1);
      expect(results.filter((result) => !result)).toHaveLength(1);
      const winnerIndex = results.findIndex(Boolean);
      const winnerPassword =
        winnerIndex === 0 ? 'winner-password-A' : 'winner-password-B';
      const stored = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { password: true },
      });
      expect(AuthService.comparePassword(winnerPassword, stored.password!)).toBe(
        true
      );
      const revoked = await prisma.session.findMany({
        where: { id: { in: sessions.map((session) => session.id) } },
        select: { revokedAt: true },
      });
      expect(revoked.every((session) => session.revokedAt !== null)).toBe(true);
    } finally {
      await prisma.user.deleteMany({ where: { id: user.id } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
