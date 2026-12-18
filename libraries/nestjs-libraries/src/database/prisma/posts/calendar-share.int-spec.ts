import { describe, expect, inject, it, vi } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { createHmac } from 'crypto';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaRepository, PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { CalendarShareRepository, type CalendarShareTarget } from './calendar-share.repository';
import { CalendarShareService } from './calendar-share.service';

describe('CalendarShare (integration)', () => {
  it('keeps public posts scoped and persists channelless client review transitions', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new CalendarShareRepository(
      new PrismaRepository<'calendarShare' | 'post'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgId = `calendar-org-${suffix}`;
    const otherOrgId = `calendar-other-${suffix}`;
    const campaignId = `campaign-${suffix}`;
    const otherCampaignId = `campaign-other-${suffix}`;
    const brandId = `brand-${suffix}`;
    const postId = `post-${suffix}`;
    const channellessPostId = `post-channelless-${suffix}`;
    const token = `calendar-token-${suffix}`;
    const start = new Date(Date.now() - 86400000);
    const end = new Date(Date.now() + 86400000);
    const target: CalendarShareTarget = {
      organizationId: orgId,
      scope: 'CAMPAIGN',
      scopeKey: `campaign:${campaignId}`,
      campaignId,
      brandId: null,
    };
    const campaigns = { get: async (id: string, org: string) => id === campaignId && org === orgId ? { id, name: 'Launch' } : null };
    const brands = { getBrandOwnedStrict: async () => ({ id: brandId, name: 'Sunny' }) };
    const auditEntries: any[] = [];
    const audit = { create: async (entry: any) => { auditEntries.push(entry); return entry; } };
    const service = new CalendarShareService(repository, campaigns as any, brands as any, audit as any);

    try {
      await prisma.organization.createMany({ data: [{ id: orgId, name: 'Calendar Org' }, { id: otherOrgId, name: 'Other Org' }] });
      await prisma.campaign.createMany({ data: [
        { id: campaignId, organizationId: orgId, name: 'Launch' },
        { id: otherCampaignId, organizationId: orgId, name: 'Other campaign' },
      ] });
      await prisma.aIBrandProfile.create({ data: { id: brandId, organizationId: orgId, name: 'Sunny' } });
      await prisma.integration.create({
        data: {
          id: `integration-${suffix}`,
          organizationId: orgId,
          internalId: `internal-${suffix}`,
          name: 'Sunny Instagram',
          providerIdentifier: 'instagram',
          type: 'channel',
          token: 'test-only',
        },
      });
      await prisma.integration.create({
        data: {
          id: `integration-other-${suffix}`,
          organizationId: otherOrgId,
          internalId: `internal-other-${suffix}`,
          name: 'Other Instagram',
          providerIdentifier: 'instagram',
          type: 'channel',
          token: 'test-only',
        },
      });
      await prisma.post.createMany({ data: [
        {
          id: postId,
          organizationId: orgId,
          integrationId: `integration-${suffix}`,
          campaignId,
          brandId,
          group: `group-${suffix}`,
          content: '<p>Client caption</p><script>alert(1)</script>',
          image: JSON.stringify([{ path: '/uploads/image.png?token=private' }]),
          publishDate: new Date(),
          state: 'DRAFT',
          approvalStatus: 'pending',
        },
        {
          id: channellessPostId,
          organizationId: orgId,
          integrationId: null,
          campaignId,
          brandId,
          group: `group-channelless-${suffix}`,
          content: '<p>Channelless draft</p>',
          publishDate: new Date(),
          state: 'DRAFT',
          approvalStatus: 'pending',
        },
        {
          organizationId: orgId,
          integrationId: `integration-${suffix}`,
          campaignId: otherCampaignId,
          group: `group-other-${suffix}`,
          content: 'Not in the shared campaign',
          publishDate: new Date(),
          state: 'DRAFT',
          approvalStatus: 'pending',
        },
        {
          organizationId: otherOrgId,
          integrationId: `integration-other-${suffix}`,
          group: `group-foreign-${suffix}`,
          content: 'Foreign organization',
          publishDate: new Date(),
          state: 'DRAFT',
          approvalStatus: 'pending',
        },
      ] });
      await repository.createShareIfAbsent(target, {
        token,
        enabled: true,
        approvalsEnabled: true,
        expiresAt: new Date(Date.now() + 86400000),
      });

      const calendar = await service.getPublicCalendar(token, start.toISOString(), end.toISOString());
      expect(calendar.title).toBe('Launch');
      expect(calendar.posts).toHaveLength(2);
      const connectedPost = calendar.posts.find((post) => post.content === '<p>Client caption</p>');
      expect(connectedPost?.media).toEqual([{ path: '/uploads/image.png', kind: 'image' }]);
      const channellessPost = calendar.posts.find((post) => post.content === '<p>Channelless draft</p>');
      expect(channellessPost).toMatchObject({ platform: null, reviewable: true, approvalStatus: 'pending' });
      expect(JSON.stringify(calendar)).not.toContain(orgId);
      expect(JSON.stringify(calendar)).not.toContain(token);
      expect(JSON.stringify(calendar)).not.toContain('private');

      const reference = createHmac('sha256', token).update(channellessPostId).digest('base64url');
      const approved = await service.reviewPost(token, reference, 'approve', 'Client Name');
      expect(approved.approvalStatus).toBe('approved');
      const approvedPost = await prisma.post.findUniqueOrThrow({ where: { id: channellessPostId } });
      expect(approvedPost).toMatchObject({
        state: 'DRAFT',
        approvalStatus: 'approved',
        approvedById: null,
        approvedAt: null,
        clientApprovedBy: 'Client Name',
      });
      expect(approvedPost.clientApprovedAt).not.toBeNull();
      expect(auditEntries).toHaveLength(1);
      expect(auditEntries[0]).toMatchObject({
        organizationId: orgId,
        action: 'campaign.draft.client_approve',
        entity: 'campaign',
        entityId: campaignId,
        entityName: 'Launch',
      });
      await expect(service.reviewPost(token, reference, 'request-changes', 'Other Client')).rejects.toBeInstanceOf(NotFoundException);

      await prisma.post.update({ where: { id: channellessPostId }, data: { approvalStatus: 'pending' } });
      await service.reviewPost(token, reference, 'request-changes', 'Client Name', 'Revise the caption');
      const rejectedPost = await prisma.post.findUniqueOrThrow({ where: { id: channellessPostId } });
      expect(rejectedPost).toMatchObject({
        state: 'DRAFT',
        approvalStatus: 'rejected',
        clientApprovedBy: null,
        clientApprovedAt: null,
        clientChangesRequestedBy: 'Client Name',
        clientChangeNote: 'Revise the caption',
      });
      expect(rejectedPost.clientChangesRequestedAt).not.toBeNull();

      await service.disableShare(orgId, { scope: 'CAMPAIGN', campaignId });
      await expect(service.getPublicCalendar(token, start.toISOString(), end.toISOString())).rejects.toBeInstanceOf(NotFoundException);
      const enabled = await service.saveShare(orgId, {
        scope: 'CAMPAIGN', campaignId, enabled: true, expiresAt: new Date(Date.now() + 86400000).toISOString(),
      });
      expect(enabled.token).not.toBe(token);
      await expect(service.getPublicCalendar(token, start.toISOString(), end.toISOString())).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.getPublicCalendar(enabled.token, start.toISOString(), end.toISOString())).resolves.toMatchObject({ title: 'Launch' });

      await prisma.calendarShare.update({ where: { token: enabled.token }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await expect(service.getPublicCalendar(enabled.token, start.toISOString(), end.toISOString())).rejects.toBeInstanceOf(NotFoundException);
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: [orgId, otherOrgId] } } });
      await prisma.$disconnect();
    }
  });

  it('converges concurrent first saves and re-enables on one persisted token', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new CalendarShareRepository(
      new PrismaRepository<'calendarShare' | 'post'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgId = `calendar-race-${suffix}`;
    const service = new CalendarShareService(
      repository,
      { get: async () => null } as any,
      { getBrandOwnedStrict: async () => null } as any,
      { create: async () => ({}) } as any,
    );
    const start = new Date(Date.now() - 86400000).toISOString();
    const end = new Date(Date.now() + 86400000).toISOString();

    try {
      await prisma.organization.create({ data: { id: orgId, name: 'Race Org' } });

      const [first, second] = await Promise.all([
        service.saveShare(orgId, { scope: 'ALL' }),
        service.saveShare(orgId, { scope: 'ALL' }),
      ]);
      expect(first.token).toBe(second.token);
      await expect(service.getPublicCalendar(first.token, start, end)).resolves.toMatchObject({ scope: 'ALL' });

      await service.disableShare(orgId, { scope: 'ALL' });
      const [reenabledA, reenabledB] = await Promise.all([
        service.saveShare(orgId, { scope: 'ALL', enabled: true }),
        service.saveShare(orgId, { scope: 'ALL', enabled: true }),
      ]);
      expect(reenabledA.token).toBe(reenabledB.token);
      expect(reenabledA.token).not.toBe(first.token);
      await expect(service.getPublicCalendar(reenabledA.token, start, end)).resolves.toMatchObject({ scope: 'ALL' });
      await expect(service.getPublicCalendar(first.token, start, end)).rejects.toBeInstanceOf(NotFoundException);
    } finally {
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });

  it('keeps a link disabled when a settings save interleaves with a disable', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new CalendarShareRepository(
      new PrismaRepository<'calendarShare' | 'post'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgId = `calendar-disable-race-${suffix}`;
    const service = new CalendarShareService(
      repository,
      { get: async () => null } as any,
      { getBrandOwnedStrict: async () => null } as any,
      { create: async () => ({}) } as any,
    );

    try {
      await prisma.organization.create({ data: { id: orgId, name: 'Disable Race Org' } });
      await service.saveShare(orgId, { scope: 'ALL', enabled: true, approvalsEnabled: true });

      const originalFindShare = repository.findShare.bind(repository);
      let releaseRead!: () => void;
      let markReadReached!: () => void;
      const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
      const readReached = new Promise<void>((resolve) => { markReadReached = resolve; });
      let firstRead = true;
      const spy = vi.spyOn(repository, 'findShare').mockImplementation(async (...args) => {
        const result = await originalFindShare(...args);
        if (firstRead) {
          firstRead = false;
          markReadReached();
          await readGate;
        }
        return result;
      });

      const pendingSave = service.saveShare(orgId, { scope: 'ALL', approvalsEnabled: false });
      await readReached;
      await service.disableShare(orgId, { scope: 'ALL' });
      releaseRead();

      const result = await pendingSave;
      spy.mockRestore();

      const persisted = await repository.findShare(orgId, 'all');
      expect(persisted?.enabled).toBe(false);
      expect(result.enabled).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });
});
