import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { CampaignNoteRepository } from './campaign-note.repository';

const REACTION_ROUNDS = 5;

async function createNoteFixture(prisma: ReturnType<typeof getTestPrisma>) {
  const organization = await prisma.organization.create({
    data: { name: `Reaction concurrency ${Date.now()}-${Math.random()}` },
  });
  const campaign = await prisma.campaign.create({
    data: { organizationId: organization.id, name: 'Reaction concurrency' },
  });
  const note = await prisma.campaignNote.create({
    data: {
      campaignId: campaign.id,
      organizationId: organization.id,
      createdById: 'reaction-concurrency-user',
      content: '<p>React to me</p>',
    },
  });
  return { organization, note };
}

async function fireConcurrentToggles(
  repository: CampaignNoteRepository,
  noteId: string,
  organizationId: string,
) {
  return Promise.all([
    repository.toggleReaction(noteId, 'user-1', '👍', organizationId),
    repository.toggleReaction(noteId, 'user-1', '👍', organizationId),
  ]);
}

describe('CampaignNoteRepository — concurrent reaction toggles (KAN-1093)', () => {
  it('serializes two toggles when the reaction is initially absent', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new CampaignNoteRepository(
      prisma as unknown as PrismaService,
    );
    const { organization, note } = await createNoteFixture(prisma);

    try {
      for (let round = 0; round < REACTION_ROUNDS; round++) {
        const results = await fireConcurrentToggles(
          repository,
          note.id,
          organization.id,
        );

        // Two serialized toggles must both succeed and flip the state once each.
        expect(results.map((result) => result.reacted).sort()).toEqual([
          false,
          true,
        ]);
        expect(
          await prisma.campaignNoteReaction.count({ where: { noteId: note.id } }),
        ).toBe(0);
      }
    } finally {
      await prisma.organization.delete({ where: { id: organization.id } });
      await prisma.$disconnect();
    }
  });

  it('serializes two toggles when the reaction initially exists', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new CampaignNoteRepository(
      prisma as unknown as PrismaService,
    );
    const { organization, note } = await createNoteFixture(prisma);
    await prisma.campaignNoteReaction.create({
      data: { noteId: note.id, userId: 'user-1', emoji: '👍' },
    });

    try {
      for (let round = 0; round < REACTION_ROUNDS; round++) {
        const results = await fireConcurrentToggles(
          repository,
          note.id,
          organization.id,
        );

        expect(results.map((result) => result.reacted).sort()).toEqual([
          false,
          true,
        ]);
        expect(
          await prisma.campaignNoteReaction.count({ where: { noteId: note.id } }),
        ).toBe(1);
      }
    } finally {
      await prisma.organization.delete({ where: { id: organization.id } });
      await prisma.$disconnect();
    }
  });
});
