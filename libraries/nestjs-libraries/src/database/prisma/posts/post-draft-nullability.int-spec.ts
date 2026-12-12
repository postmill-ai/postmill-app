import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';

describe('Post draft nullability (integration)', () => {
  it('round-trips a text-only draft with null date and channel', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    try {
      const columns = await prisma.$queryRaw<Array<{ is_nullable: string }>>`
        SELECT "is_nullable"
        FROM "information_schema"."columns"
        WHERE "table_name" = 'Post'
          AND "column_name" IN ('publishDate', 'integrationId')
        ORDER BY "column_name"
      `;
      expect(columns).toEqual([
        { is_nullable: 'YES' },
        { is_nullable: 'YES' },
      ]);

      const organization = await prisma.organization.create({
        data: { name: 'Draft nullability test' },
      });
      const draft = await prisma.post.create({
        data: {
          state: 'DRAFT',
          content: 'Text-only draft',
          group: 'draft-without-channel-or-date',
          organizationId: organization.id,
        },
      });

      expect(draft.publishDate).toBeNull();
      expect(draft.integrationId).toBeNull();
      await prisma.organization.delete({ where: { id: organization.id } });
    } finally {
      await prisma.$disconnect();
    }
  });
});
