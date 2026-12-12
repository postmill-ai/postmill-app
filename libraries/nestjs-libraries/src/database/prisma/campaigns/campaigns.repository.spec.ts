import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { CampaignsRepository } from './campaigns.repository';

describe('CampaignsRepository', () => {
  it('uses DbNull when clearing campaign goals', async () => {
    const update = vi.fn();
    const repository = new CampaignsRepository({
      campaign: { update },
    } as any);

    await repository.update('campaign-1', 'org-1', { goals: null });

    expect(update).toHaveBeenCalledWith({
      where: { id: 'campaign-1', organizationId: 'org-1' },
      data: { goals: Prisma.DbNull },
    });
  });

  it('passes campaign goal arrays through unchanged', async () => {
    const update = vi.fn();
    const repository = new CampaignsRepository({
      campaign: { update },
    } as any);
    const goals = [{ metric: 'posts', target: 10 }];

    await repository.update('campaign-1', 'org-1', {
      name: 'Renamed',
      goals,
    });

    expect(update).toHaveBeenCalledWith({
      where: { id: 'campaign-1', organizationId: 'org-1' },
      data: { name: 'Renamed', goals },
    });
  });

  it('uses DbNull when clearing campaign tags', async () => {
    const update = vi.fn();
    const repository = new CampaignsRepository({
      campaign: { update },
    } as any);

    await repository.update('campaign-1', 'org-1', { tags: null });

    expect(update).toHaveBeenCalledWith({
      where: { id: 'campaign-1', organizationId: 'org-1' },
      data: { tags: Prisma.DbNull },
    });
  });

  it('preserves undefined goals and tags on update', async () => {
    const update = vi.fn();
    const repository = new CampaignsRepository({
      campaign: { update },
    } as any);

    await repository.update('campaign-1', 'org-1', {
      name: 'Renamed',
      goals: undefined,
      tags: undefined,
    });

    expect(update).toHaveBeenCalledWith({
      where: { id: 'campaign-1', organizationId: 'org-1' },
      data: { name: 'Renamed', goals: undefined, tags: undefined },
    });
  });

  it('uses DbNull for null goals and tags on create', async () => {
    const create = vi.fn();
    const repository = new CampaignsRepository({
      campaign: { create },
    } as any);

    await repository.create({
      organizationId: 'org-1',
      name: 'Copy',
      goals: null,
      tags: null,
    });

    expect(create).toHaveBeenCalledWith({
      data: {
        organizationId: 'org-1',
        name: 'Copy',
        goals: Prisma.DbNull,
        tags: Prisma.DbNull,
      },
    });
  });
});
