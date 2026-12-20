import { describe, it, expect, vi } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { CampaignTagService } from './campaign-item.service';

function makeService(overrides: any = {}) {
  const items = {
    tag: vi.fn().mockResolvedValue({}),
    untag: vi.fn().mockResolvedValue({ count: 1 }),
    setPostCampaign: vi.fn().mockResolvedValue({ count: 1 }),
    getPostCampaignId: vi.fn().mockResolvedValue(null),
    copyAllToCampaign: vi.fn().mockResolvedValue(0),
    deleteExpired: vi.fn().mockResolvedValue({ count: 0 }),
    ...overrides.items,
  };
  const resolver = {
    resolveBatch: vi.fn().mockResolvedValue(new Map()),
    ...overrides.resolver,
  };
  const campaigns = {
    findById: vi.fn().mockResolvedValue({ id: 'c1', organizationId: 'org1', name: 'Launch' }),
    ...overrides.campaigns,
  };
  const audit = { create: vi.fn().mockResolvedValue({}) };

  const service = new CampaignTagService(
    items as any,
    resolver as any,
    campaigns as any,
    audit as any
  );
  return { service, items, resolver, campaigns, audit };
}

describe('CampaignTagService.tagItem', () => {
  it('rejects a foreign non-POST entityId (resolver empty) and does not upsert', async () => {
    const { service, items, resolver } = makeService({
      resolver: { resolveBatch: vi.fn().mockResolvedValue(new Map()) },
    });

    await expect(
      service.tagItem('org1', 'c1', 'u1', 'channel', 'foreign-int')
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(resolver.resolveBatch).toHaveBeenCalledWith('org1', 'INTEGRATION', ['foreign-int']);
    expect(items.tag).not.toHaveBeenCalled();
  });

  it('upserts a valid, org-owned non-POST entity', async () => {
    const { service, items } = makeService({
      resolver: {
        resolveBatch: vi
          .fn()
          .mockResolvedValue(new Map([['int1', { id: 'int1', name: 'YouTube' }]])),
      },
    });

    const res = await service.tagItem('org1', 'c1', 'u1', 'channel', 'int1');

    expect(res).toEqual({ success: true });
    expect(items.tag).toHaveBeenCalledWith({
      campaignId: 'c1',
      organizationId: 'org1',
      entityType: 'INTEGRATION',
      entityId: 'int1',
      createdById: 'u1',
    });
  });

  it('tags an existing, org-owned, non-deleted POST', async () => {
    const { service, items, resolver, audit } = makeService();

    const res = await service.tagItem('org1', 'c1', 'u1', 'post', 'p1');

    expect(res).toEqual({ success: true });
    expect(items.setPostCampaign).toHaveBeenCalledWith('org1', 'p1', 'c1');
    expect(items.tag).not.toHaveBeenCalled();
    // POST resolves its name via the fixed 'a post' short-circuit, never the resolver.
    expect(resolver.resolveBatch).not.toHaveBeenCalled();
    expect(audit.create).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'campaign.item.add',
        details: JSON.stringify({ entityType: 'post', entityId: 'p1', itemName: 'a post' }),
      })
    );
  });

  it('rejects a missing, foreign, or soft-deleted POST (zero update count) without auditing', async () => {
    const { service, items, audit } = makeService({
      items: { setPostCampaign: vi.fn().mockResolvedValue({ count: 0 }) },
    });

    await expect(service.tagItem('org1', 'c1', 'u1', 'post', 'p1')).rejects.toBeInstanceOf(
      NotFoundException
    );

    expect(items.setPostCampaign).toHaveBeenCalledWith('org1', 'p1', 'c1');
    expect(audit.create).not.toHaveBeenCalled();
  });

  describe('purgeExpiredItems', () => {
    it('delegates to the repository and returns the deleted count', async () => {
      const { service, items } = makeService({
        items: { deleteExpired: vi.fn().mockResolvedValue({ count: 5 }) },
      });

      const result = await service.purgeExpiredItems(30);

      expect(items.deleteExpired).toHaveBeenCalledWith(30, expect.any(Date));
      expect(result).toEqual({ deleted: 5 });
    });
  });
});


describe('CampaignTagService.untagItem', () => {
  it('untags a non-POST item and audits the removal', async () => {
    const { service, items, resolver, audit } = makeService({
      resolver: {
        resolveBatch: vi
          .fn()
          .mockResolvedValue(new Map([['int1', { id: 'int1', name: 'YouTube' }]])),
      },
    });

    const res = await service.untagItem('org1', 'c1', 'u1', 'channel', 'int1');

    expect(res).toEqual({ success: true });
    expect(items.untag).toHaveBeenCalledWith('c1', 'org1', 'INTEGRATION', 'int1');
    expect(audit.create).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'campaign.item.remove',
        details: JSON.stringify({
          entityType: 'channel',
          entityId: 'int1',
          itemName: 'YouTube',
        }),
      })
    );
  });

  it('rejects a missing, foreign, or not-tagged non-POST item when no row was deleted', async () => {
    const { service, items, audit } = makeService({
      items: { untag: vi.fn().mockResolvedValue({ count: 0 }) },
    });

    await expect(
      service.untagItem('org1', 'c1', 'u1', 'channel', 'not-on-campaign')
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(items.untag).toHaveBeenCalledWith('c1', 'org1', 'INTEGRATION', 'not-on-campaign');
    expect(audit.create).not.toHaveBeenCalled();
  });

  it('untags a POST that is on this campaign and audits the removal', async () => {
    const { service, items, audit } = makeService({
      items: { getPostCampaignId: vi.fn().mockResolvedValue('c1') },
    });

    const res = await service.untagItem('org1', 'c1', 'u1', 'post', 'p1');

    expect(res).toEqual({ success: true });
    expect(items.setPostCampaign).toHaveBeenCalledWith('org1', 'p1', null);
    expect(audit.create).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'campaign.item.remove',
        details: JSON.stringify({ entityType: 'post', entityId: 'p1', itemName: 'a post' }),
      })
    );
  });

  it('rejects a POST that is on another campaign without clearing or auditing', async () => {
    const { service, items, audit } = makeService({
      items: { getPostCampaignId: vi.fn().mockResolvedValue('other-campaign') },
    });

    await expect(
      service.untagItem('org1', 'c1', 'u1', 'post', 'p1')
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(items.setPostCampaign).not.toHaveBeenCalled();
    expect(audit.create).not.toHaveBeenCalled();
  });

  it('rejects a missing, foreign, or soft-deleted POST without auditing', async () => {
    const { service, items, audit } = makeService({
      items: { getPostCampaignId: vi.fn().mockResolvedValue(null) },
    });

    await expect(
      service.untagItem('org1', 'c1', 'u1', 'post', 'missing-post')
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(items.setPostCampaign).not.toHaveBeenCalled();
    expect(audit.create).not.toHaveBeenCalled();
  });

  it('rejects a POST when clearing the campaign affected zero rows', async () => {
    const { service, items, audit } = makeService({
      items: {
        getPostCampaignId: vi.fn().mockResolvedValue('c1'),
        setPostCampaign: vi.fn().mockResolvedValue({ count: 0 }),
      },
    });

    await expect(
      service.untagItem('org1', 'c1', 'u1', 'post', 'p1')
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(items.setPostCampaign).toHaveBeenCalledWith('org1', 'p1', null);
    expect(audit.create).not.toHaveBeenCalled();
  });
});

describe('CampaignTagService.copyTags', () => {
  it('verifies target campaign ownership before copying', async () => {
    const { service, items, campaigns } = makeService({
      campaigns: {
        findById: vi.fn().mockImplementation((id: string) =>
          id === 'target' ? { id: 'target', organizationId: 'org1', name: 'Target' } : null
        ),
      },
    });

    const result = await service.copyTags('org1', 'source', 'target', 'u1');

    expect(campaigns.findById).toHaveBeenCalledWith('target', 'org1');
    expect(items.copyAllToCampaign).toHaveBeenCalledWith('source', 'target', 'org1', 'u1');
    expect(result).toBe(0);
  });

  it('rejects copying to a campaign owned by another org', async () => {
    const { service, items } = makeService({
      campaigns: {
        findById: vi.fn().mockResolvedValue(null),
      },
    });

    await expect(service.copyTags('org1', 'source', 'foreign-target', 'u1')).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect(items.copyAllToCampaign).not.toHaveBeenCalled();
  });
});
