import { describe, expect, it, vi } from 'vitest';
import { DesignShareRepository } from './design-share.repository';

const makeRepository = () => {
  const model = {
    design: { findFirst: vi.fn() },
    designShare: {
      findFirst: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    designShareComment: { create: vi.fn() },
  };
  return {
    model,
    repository: new DesignShareRepository(
      { model } as any,
      { model } as any,
      { model } as any,
    ),
  };
};

describe('DesignShareRepository', () => {
  it('resolves only enabled, unexpired shares whose design is not soft-deleted', async () => {
    const { model, repository } = makeRepository();
    const now = new Date('2026-11-19T00:00:00.000Z');
    model.designShare.findFirst.mockResolvedValue(null);

    await repository.findActiveByToken('token', now);

    expect(model.designShare.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        token: 'token',
        enabled: true,
        expiresAt: { gt: now },
        design: { deletedAt: null },
      },
    }));
  });

  it('scopes design and management reads by organization', async () => {
    const { model, repository } = makeRepository();
    await repository.findDesign('org-1', 'design-1');
    await repository.findShareByDesign('org-1', 'design-1');

    expect(model.design.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'design-1', organizationId: 'org-1', deletedAt: null },
    }));
    expect(model.designShare.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { designId: 'design-1', organizationId: 'org-1' },
    }));
  });

  it('creates the first share and reuses the winner on a unique race', async () => {
    const { model, repository } = makeRepository();
    const expiresAt = new Date();
    const data = { token: 'new-token', enabled: false, commentsEnabled: true, expiresAt };
    model.designShare.create.mockResolvedValue({ id: 'share-1' });

    await expect(repository.createShareIfAbsent('org-1', 'design-1', data)).resolves.toEqual({ id: 'share-1' });
    expect(model.designShare.create).toHaveBeenCalledWith({
      data: { organizationId: 'org-1', designId: 'design-1', ...data },
      include: expect.anything(),
    });

    model.designShare.create.mockRejectedValue({ code: 'P2002' });
    await expect(repository.createShareIfAbsent('org-1', 'design-1', data)).resolves.toBeNull();

    model.designShare.create.mockRejectedValue({ code: 'P2025' });
    await expect(repository.createShareIfAbsent('org-1', 'design-1', data)).rejects.toEqual({ code: 'P2025' });
  });

  it('updates settings without touching the token and rotates only while disabled', async () => {
    const { model, repository } = makeRepository();
    const expiresAt = new Date();
    const settings = { enabled: true, commentsEnabled: true, expiresAt };
    model.designShare.findFirst.mockResolvedValue({ id: 'share-1', token: 'persisted-token' });

    await repository.updateShare('org-1', 'design-1', settings);
    expect(model.designShare.updateMany).toHaveBeenLastCalledWith({
      where: { designId: 'design-1', organizationId: 'org-1' },
      data: settings,
    });

    model.designShare.updateMany.mockResolvedValue({ count: 0 });
    await expect(repository.rotateTokenIfDisabled('org-1', 'design-1', {
      token: 'rotated-token',
      ...settings,
      resetApproval: true,
    })).resolves.toBeNull();

    model.designShare.updateMany.mockResolvedValue({ count: 1 });
    await expect(repository.rotateTokenIfDisabled('org-1', 'design-1', {
      token: 'rotated-token',
      ...settings,
      resetApproval: true,
    })).resolves.toEqual({ id: 'share-1', token: 'persisted-token' });
    expect(model.designShare.updateMany).toHaveBeenLastCalledWith({
      where: { designId: 'design-1', organizationId: 'org-1', enabled: false },
      data: {
        token: 'rotated-token',
        enabled: true,
        commentsEnabled: true,
        expiresAt,
        approvedAt: null,
        approvedBy: null,
      },
    });
  });

  it('claims approval atomically only while unapproved', async () => {
    const { model, repository } = makeRepository();
    model.designShare.findFirst.mockResolvedValue({ id: 'share-1', comments: [] });
    const approvedAt = new Date();

    await repository.approveFirst('org-1', 'share-1', 'Client', approvedAt);

    expect(model.designShare.updateMany).toHaveBeenCalledWith({
      where: { id: 'share-1', organizationId: 'org-1', approvedAt: null },
      data: { approvedBy: 'Client', approvedAt },
    });
  });

  it('bounds comment lists to the latest 100 for chronological presentation', async () => {
    const { model, repository } = makeRepository();
    await repository.findShareByDesign('org-1', 'design-1');
    const call = model.designShare.findFirst.mock.calls[0][0];
    expect(call.include.comments.orderBy).toEqual({ createdAt: 'desc' });
    expect(call.include.comments.take).toBe(100);
    expect(call.include.comments.select).not.toHaveProperty('organizationId');
  });
});
