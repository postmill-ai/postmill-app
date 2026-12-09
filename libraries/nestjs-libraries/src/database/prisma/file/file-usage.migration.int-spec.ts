import { execSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createTestDatabase, getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';

const PKG_ROOT = path.resolve(__dirname, '../../../..');

describe('file usage migration (integration)', () => {
  it('deploys from empty with safe defaults and the org-scoped action unique constraint', async () => {
    const { url, drop } = await createTestDatabase('_file_usage_migration', { pushSchema: false });
    const prisma = getTestPrisma(url);

    try {
      execSync('pnpm exec prisma migrate deploy --schema src/database/prisma/schema.prisma', {
        cwd: PKG_ROOT,
        env: { ...process.env, DATABASE_URL: url },
        stdio: 'inherit',
      });

      const org = await prisma.organization.create({ data: { name: 'Migration org' } });
      const file = await prisma.file.create({
        data: { organizationId: org.id, name: 'existing.png', path: '/uploads/existing.png' },
      });
      expect(file.usageCount).toBe(0);
      expect(file.lastUsedAt).toBeNull();

      const actionId = randomUUID();
      await prisma.fileUsageEvent.create({
        data: { organizationId: org.id, fileId: file.id, action: 'insert', actionId },
      });
      await expect(prisma.fileUsageEvent.create({
        data: { organizationId: org.id, fileId: file.id, action: 'insert', actionId },
      })).rejects.toMatchObject({ code: 'P2002' });

      await prisma.organization.delete({ where: { id: org.id } });
      expect(await prisma.fileUsageEvent.count({ where: { fileId: file.id } })).toBe(0);
    } finally {
      await prisma.$disconnect();
      await drop();
    }
  });
});
