import { inject, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { RetentionRepository } from './retention.repository';

const BLANK_DOC: Record<string, unknown> = {
  mode: 'image',
  outputs: [{ children: [], pages: [{ children: [] }], width: 1080, height: 1080 }],
};
const CONTENT_DOC: Record<string, unknown> = {
  mode: 'image',
  outputs: [
    { children: [{ type: 'text', text: 'hello' }], pages: [{ children: [] }], width: 1080, height: 1080 },
  ],
};

/**
 * Retention runs against an unlocked candidate read, so these specs reproduce
 * the interleaving that matters: a user save commits after `findMany` returns
 * the stale blank snapshot but before the destructive write executes. The
 * proxy fires the save on the first candidate read, exactly between the two.
 */
const withSaveAfterCandidateRead = (
  prisma: PrismaClient,
  save: () => Promise<void>
) => {
  let fired = false;
  const wrapped = new Proxy(prisma as any, {
    get(target, prop, receiver) {
      if (prop !== 'design') {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      const design = target.design;
      return new Proxy(design, {
        get(model, modelProp, modelReceiver) {
          if (modelProp === 'findMany') {
            return async (...args: any[]) => {
              const rows = await design.findMany(...args);
              if (!fired) {
                fired = true;
                await save();
              }
              return rows;
            };
          }
          const value = Reflect.get(model, modelProp, modelReceiver);
          return typeof value === 'function' ? value.bind(model) : value;
        },
      });
    },
  });
  return wrapped as unknown as PrismaClient;
};

describe('RetentionRepository — blank design purge (integration)', () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const orgId = `retention-org-${suffix}`;
  const userId = `retention-user-${suffix}`;
  let prisma: PrismaClient;

  const cutoff = () => new Date(Date.now() - 86_400_000);
  const old = () => new Date(Date.now() - 2 * 86_400_000);

  /** Backdate updatedAt; Prisma's @updatedAt would otherwise stamp "now". */
  const backdate = (id: string, at = old()) =>
    prisma.$executeRaw`UPDATE "Design" SET "updatedAt" = ${at} WHERE "id" = ${id}`;

  const seedDesign = async (options: {
    id: string;
    doc?: unknown;
    previewFileId?: string | null;
    name?: string;
    isUserNamed?: boolean;
    updatedAt?: Date;
  }) => {
    await prisma.design.create({
      data: {
        id: options.id,
        organizationId: orgId,
        createdById: userId,
        name: options.name ?? 'Untitled Design',
        isUserNamed: options.isUserNamed ?? false,
        doc: (options.doc ?? BLANK_DOC) as any,
        previewFileId: options.previewFileId ?? null,
      },
    });
    await backdate(options.id, options.updatedAt ?? old());
  };

  const seedFile = (id: string) =>
    prisma.file.create({
      data: {
        id,
        organizationId: orgId,
        name: `${id}.png`,
        path: `/retention/${suffix}/${id}.png`,
        type: 'image',
      },
    });

  const deletedAtOf = async (table: 'design' | 'file', id: string) => {
    if (table === 'design') {
      return (await prisma.design.findUnique({ where: { id } }))?.deletedAt;
    }
    return (await prisma.file.findUnique({ where: { id } }))?.deletedAt;
  };

  beforeAll(async () => {
    prisma = getTestPrisma(inject('dbUrl'));
    await prisma.organization.create({ data: { id: orgId, name: 'Retention' } });
    await prisma.user.create({
      data: { id: userId, email: `retention-${suffix}@example.test`, providerName: 'LOCAL' },
    });
  });

  afterAll(async () => {
    // Designs reference preview files, so drop the designs first.
    await prisma.design.deleteMany({ where: { organizationId: orgId } });
    await prisma.file.deleteMany({ where: { organizationId: orgId } });
    await prisma.organization.delete({ where: { id: orgId } });
    await prisma.user.delete({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it('trashes an eligible blank design and its preview only', async () => {
    const keepDesignId = `keep-${suffix}`;
    await seedFile(`preview-${suffix}`);
    await seedFile(`keep-preview-${suffix}`);
    await seedDesign({ id: `blank-${suffix}`, previewFileId: `preview-${suffix}` });
    await seedDesign({
      id: keepDesignId,
      doc: CONTENT_DOC,
      previewFileId: `keep-preview-${suffix}`,
    });

    const repo = new RetentionRepository(prisma as any);
    const purged = await repo.purgeBlankDesigns(cutoff());

    expect(purged).toBe(1);
    expect(await deletedAtOf('design', `blank-${suffix}`)).toBeInstanceOf(Date);
    expect(await deletedAtOf('design', keepDesignId)).toBeNull();
    expect(await deletedAtOf('file', `preview-${suffix}`)).toBeInstanceOf(Date);
    expect(await deletedAtOf('file', `keep-preview-${suffix}`)).toBeNull();
  });

  it('never sweeps a blank design the user has named', async () => {
    const designId = `named-${suffix}`;
    await seedDesign({
      id: designId,
      name: 'Q4 launch',
      isUserNamed: true,
    });

    const repo = new RetentionRepository(prisma as any);
    expect(await repo.purgeBlankDesigns(cutoff())).toBe(0);
    expect(await deletedAtOf('design', designId)).toBeNull();
  });

  it('never sweeps a background-only design', async () => {
    const designId = `background-${suffix}`;
    await seedDesign({
      id: designId,
      doc: {
        mode: 'image',
        outputs: [{ children: [], bg: { type: 'image', src: '/uploads/bg.png' } }],
      },
    });

    const repo = new RetentionRepository(prisma as any);
    expect(await repo.purgeBlankDesigns(cutoff())).toBe(0);
    expect(await deletedAtOf('design', designId)).toBeNull();
  });

  it('keeps a design whose content save lands after the candidate read', async () => {
    const designId = `raced-${suffix}`;
    await seedFile(`raced-preview-${suffix}`);
    await seedDesign({ id: designId, previewFileId: `raced-preview-${suffix}` });

    // The save path: PUT /media/designs/:id → DesignRepository.update →
    // design.update replaces the doc and advances updatedAt.
    const raced = withSaveAfterCandidateRead(prisma, async () => {
      await prisma.design.update({
        where: { id: designId },
        data: { doc: CONTENT_DOC as any },
      });
    });
    const repo = new RetentionRepository(raced as any);

    expect(await repo.purgeBlankDesigns(cutoff())).toBe(0);

    const design = await prisma.design.findUnique({ where: { id: designId } });
    expect(design?.deletedAt).toBeNull();
    expect(design?.doc).toEqual(CONTENT_DOC);
    expect(await deletedAtOf('file', `raced-preview-${suffix}`)).toBeNull();
  });

  it('keeps a design renamed after the candidate read', async () => {
    const designId = `renamed-${suffix}`;
    await seedFile(`renamed-preview-${suffix}`);
    await seedDesign({ id: designId, previewFileId: `renamed-preview-${suffix}` });

    const raced = withSaveAfterCandidateRead(prisma, async () => {
      // Renaming through the API also flips isUserNamed (DesignService).
      await prisma.design.update({
        where: { id: designId },
        data: { name: 'Q4 launch', isUserNamed: true },
      });
    });
    const repo = new RetentionRepository(raced as any);

    expect(await repo.purgeBlankDesigns(cutoff())).toBe(0);
    expect(await deletedAtOf('design', designId)).toBeNull();
    expect(await deletedAtOf('file', `renamed-preview-${suffix}`)).toBeNull();
  });

  it('keeps a design whose blank doc was saved again after the candidate read', async () => {
    const designId = `resaved-${suffix}`;
    await seedDesign({ id: designId, previewFileId: null });

    // Same blank doc, but the row was touched inside the retention window.
    const raced = withSaveAfterCandidateRead(prisma, async () => {
      await prisma.design.update({
        where: { id: designId },
        data: { doc: BLANK_DOC as any },
      });
    });
    const repo = new RetentionRepository(raced as any);

    expect(await repo.purgeBlankDesigns(cutoff())).toBe(0);
    expect(await deletedAtOf('design', designId)).toBeNull();
  });

  it('keeps a design whose doc changed while the row stayed past the cutoff', async () => {
    const designId = `clock-skew-${suffix}`;
    await seedDesign({ id: designId, previewFileId: null });

    // Content replaced without advancing updatedAt — e.g. a save whose
    // client timestamp lags the cutoff. Only the doc CAS can catch this.
    const raced = withSaveAfterCandidateRead(prisma, async () => {
      await prisma.$executeRaw`UPDATE "Design" SET "doc" = ${JSON.stringify(
        CONTENT_DOC
      )}::jsonb WHERE "id" = ${designId}`;
    });
    const repo = new RetentionRepository(raced as any);

    expect(await repo.purgeBlankDesigns(cutoff())).toBe(0);
    expect(await deletedAtOf('design', designId)).toBeNull();
  });

  it('does not trash a preview repointed after the candidate read', async () => {
    const designId = `repointed-${suffix}`;
    await seedFile(`old-preview-${suffix}`);
    await seedFile(`new-preview-${suffix}`);
    await seedDesign({ id: designId, previewFileId: `old-preview-${suffix}` });

    const raced = withSaveAfterCandidateRead(prisma, async () => {
      await prisma.design.update({
        where: { id: designId },
        data: { previewFileId: `new-preview-${suffix}` },
      });
    });
    const repo = new RetentionRepository(raced as any);

    expect(await repo.purgeBlankDesigns(cutoff())).toBe(0);
    expect(await deletedAtOf('design', designId)).toBeNull();
    expect(await deletedAtOf('file', `old-preview-${suffix}`)).toBeNull();
    expect(await deletedAtOf('file', `new-preview-${suffix}`)).toBeNull();
  });

  it('does not count or trash previews for a design another writer deleted', async () => {
    const designId = `concurrent-${suffix}`;
    const previewId = `concurrent-preview-${suffix}`;
    await seedFile(previewId);
    await seedDesign({ id: designId, previewFileId: previewId });

    // Hold the competing delete in an explicit uncommitted transaction until
    // the sweep has read its candidate snapshot, then let it commit before the
    // sweep's destructive write. Freezing the clock to one millisecond removes
    // the timestamp-collision luck: the old timestamp-matching predicate
    // matches this competing delete 100% of the time.
    const frozen = new Date();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(frozen);
    const writer = getTestPrisma(inject('dbUrl'));
    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => (markLocked = resolve));
    let releaseWriter!: () => void;
    const writerGate = new Promise<void>((resolve) => (releaseWriter = resolve));
    const writerDone = writer.$transaction(async (tx) => {
      await tx.design.update({
        where: { id: designId },
        data: { deletedAt: new Date() },
      });
      markLocked();
      await writerGate;
    });

    try {
      await locked;
      const raced = withSaveAfterCandidateRead(prisma, async () => {
        releaseWriter();
        await writerDone;
      });
      const repo = new RetentionRepository(raced as any);

      expect(await repo.purgeBlankDesigns(cutoff())).toBe(0);
      expect(await deletedAtOf('file', previewId)).toBeNull();
    } finally {
      releaseWriter();
      await writerDone.catch(() => undefined);
      await writer.$disconnect();
      vi.useRealTimers();
    }
  });

  it('does not trash a preview that a live design still references', async () => {
    const shared = `shared-preview-${suffix}`;
    await seedFile(shared);
    await seedDesign({ id: `sharing-blank-${suffix}`, previewFileId: shared });
    await seedDesign({
      id: `sharing-live-${suffix}`,
      doc: CONTENT_DOC,
      previewFileId: shared,
    });

    const repo = new RetentionRepository(prisma as any);
    expect(await repo.purgeBlankDesigns(cutoff())).toBe(1);

    expect(await deletedAtOf('design', `sharing-blank-${suffix}`)).toBeInstanceOf(Date);
    expect(await deletedAtOf('file', shared)).toBeNull();
  });
});
