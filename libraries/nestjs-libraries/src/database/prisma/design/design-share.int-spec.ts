import { inject, vi } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaRepository, PrismaService, PrismaTransaction } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { DesignShareRepository } from './design-share.repository';
import { DesignShareService } from './design-share.service';
import { DesignRepository } from './design.repository';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';

describe('DesignShareRepository (integration)', () => {
  it('persists feedback and approval while enforcing token, expiry, disable, and soft-delete resolution', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new DesignShareRepository(
      new PrismaRepository<'design'>(prisma as unknown as PrismaService),
      new PrismaRepository<'designShare'>(prisma as unknown as PrismaService),
      new PrismaRepository<'designShareComment'>(prisma as unknown as PrismaService),
    );
    const designRepository = new DesignRepository(
      new PrismaRepository<'design'>(prisma as unknown as PrismaService),
      new PrismaRepository<'designTemplate'>(prisma as unknown as PrismaService),
      new PrismaRepository<'designTemplateFolder'>(prisma as unknown as PrismaService),
      new PrismaRepository<'designVersion'>(prisma as unknown as PrismaService),
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'designerRecentOpen'>(prisma as unknown as PrismaService),
      new PrismaRepository<'designBatch'>(prisma as unknown as PrismaService),
      new PrismaRepository<'designShare'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `share-org-${suffix}`;
    const userId = `share-user-${suffix}`;
    const designId = `share-design-${suffix}`;
    const token = `share-token-${suffix}`;
    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Share test org' } });
      await prisma.user.create({
        data: { id: userId, email: `${suffix}@example.test`, providerName: 'LOCAL' },
      });
      await prisma.design.create({
        data: {
          id: designId,
          organizationId,
          createdById: userId,
          name: 'Shared design',
          doc: { mode: 'image', outputs: [] },
        },
      });
      const saved = (await repository.createShareIfAbsent(organizationId, designId, {
        token,
        enabled: true,
        commentsEnabled: true,
        expiresAt: new Date(Date.now() + 86400000),
      }))!;
      await repository.createComment({
        shareId: saved!.id,
        organizationId,
        authorName: 'Client',
        content: 'Feedback',
      });

      const active = await repository.findActiveByToken(token, new Date());
      expect(active).not.toBeNull();
      expect(active!.comments).toHaveLength(1);
      expect(active!.design.id).toBe(designId);

      const approvedAt = new Date();
      await repository.approveFirst(organizationId, saved.id, 'First', approvedAt);
      const second = await repository.approveFirst(organizationId, saved.id, 'Second', new Date());
      expect(second).not.toBeNull();
      expect(second!.approvedBy).toBe('First');
      expect(second!.approvedAt).toEqual(approvedAt);

      await repository.disableShare(organizationId, designId);
      expect(await repository.findActiveByToken(token, new Date())).toBeNull();
      await repository.rotateTokenIfDisabled(organizationId, designId, {
        token: 'replacement-must-not-win',
        enabled: true,
        commentsEnabled: false,
        expiresAt: new Date(Date.now() + 86400000),
        resetApproval: true,
      });
      const replacementToken = 'replacement-must-not-win';
      expect(await repository.findActiveByToken(token, new Date())).toBeNull();
      expect((await repository.findActiveByToken(replacementToken, new Date()))?.token).toBe(replacementToken);
      expect((await repository.findShareById(organizationId, saved.id))?.approvedAt).toBeNull();

      await repository.approveFirst(organizationId, saved.id, 'New client', new Date());
      await designRepository.update(designId, organizationId, {
        doc: { mode: 'image', outputs: [], revision: 2 },
      });
      const afterDesignUpdate = await repository.findShareById(organizationId, saved.id);
      expect(afterDesignUpdate?.approvedAt).toBeNull();
      expect(afterDesignUpdate?.approvedBy).toBeNull();

      await prisma.designShare.update({ where: { id: saved.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect(await repository.findActiveByToken(replacementToken, new Date())).toBeNull();
      await prisma.designShare.update({ where: { id: saved.id }, data: { expiresAt: new Date(Date.now() + 86400000) } });
      await prisma.design.update({ where: { id: designId }, data: { deletedAt: new Date() } });
      expect(await repository.findActiveByToken(replacementToken, new Date())).toBeNull();
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('converges concurrent first saves and re-enables on one persisted token', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new DesignShareRepository(
      new PrismaRepository<'design'>(prisma as unknown as PrismaService),
      new PrismaRepository<'designShare'>(prisma as unknown as PrismaService),
      new PrismaRepository<'designShareComment'>(prisma as unknown as PrismaService),
    );
    const service = new DesignShareService(
      repository,
      new DesignerDocService(),
      { renderPreviewBuffer: async () => Buffer.from('png') } as any,
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `share-race-org-${suffix}`;
    const userId = `share-race-user-${suffix}`;
    const designId = `share-race-design-${suffix}`;

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Share race org' } });
      await prisma.user.create({
        data: { id: userId, email: `${suffix}-race@example.test`, providerName: 'LOCAL' },
      });
      await prisma.design.create({
        data: {
          id: designId,
          organizationId,
          createdById: userId,
          name: 'Concurrent design',
          doc: { mode: 'image', outputs: [] },
        },
      });

      const [first, second] = await Promise.all([
        service.saveShare(organizationId, designId, {}),
        service.saveShare(organizationId, designId, {}),
      ]);
      expect(first.token).toBe(second.token);
      expect((await repository.findActiveByToken(first.token, new Date()))?.token).toBe(first.token);

      await service.disableShare(organizationId, designId);
      const [reenabledA, reenabledB] = await Promise.all([
        service.saveShare(organizationId, designId, { enabled: true }),
        service.saveShare(organizationId, designId, { enabled: true }),
      ]);
      expect(reenabledA.token).toBe(reenabledB.token);
      expect(reenabledA.token).not.toBe(first.token);
      expect(await repository.findActiveByToken(first.token, new Date())).toBeNull();
      expect((await repository.findActiveByToken(reenabledA.token, new Date()))?.token).toBe(reenabledA.token);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('keeps a link disabled when a settings save interleaves with a disable', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new DesignShareRepository(
      new PrismaRepository<'design'>(prisma as unknown as PrismaService),
      new PrismaRepository<'designShare'>(prisma as unknown as PrismaService),
      new PrismaRepository<'designShareComment'>(prisma as unknown as PrismaService),
    );
    const service = new DesignShareService(
      repository,
      new DesignerDocService(),
      { renderPreviewBuffer: async () => Buffer.from('png') } as any,
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `share-disable-race-org-${suffix}`;
    const userId = `share-disable-race-user-${suffix}`;
    const designId = `share-disable-race-design-${suffix}`;

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Share disable race org' } });
      await prisma.user.create({
        data: { id: userId, email: `${suffix}-disable-race@example.test`, providerName: 'LOCAL' },
      });
      await prisma.design.create({
        data: {
          id: designId,
          organizationId,
          createdById: userId,
          name: 'Disable race design',
          doc: { mode: 'image', outputs: [] },
        },
      });
      await service.saveShare(organizationId, designId, { enabled: true, commentsEnabled: true });

      const originalFindShare = repository.findShareByDesign.bind(repository);
      let releaseRead!: () => void;
      let markReadReached!: () => void;
      const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
      const readReached = new Promise<void>((resolve) => { markReadReached = resolve; });
      let firstRead = true;
      const spy = vi.spyOn(repository, 'findShareByDesign').mockImplementation(async (...args) => {
        const result = await originalFindShare(...args);
        if (firstRead) {
          firstRead = false;
          markReadReached();
          await readGate;
        }
        return result;
      });

      const pendingSave = service.saveShare(organizationId, designId, { commentsEnabled: false });
      await readReached;
      await service.disableShare(organizationId, designId);
      releaseRead();

      const result = await pendingSave;
      spy.mockRestore();

      const persisted = await repository.findShareByDesign(organizationId, designId);
      expect(persisted?.enabled).toBe(false);
      expect(result.enabled).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
