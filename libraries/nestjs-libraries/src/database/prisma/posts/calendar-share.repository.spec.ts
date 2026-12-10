import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CalendarShareRepository, type CalendarShareTarget } from './calendar-share.repository';

// The release page size. Kept literal so the regression still runs (and fails)
// against the unfixed repository, which does not export the constant.
const PAGE_SIZE = 1000;

const target = (scope: 'CAMPAIGN' | 'BRAND' | 'ALL'): CalendarShareTarget => ({
  organizationId: 'org-1',
  scope,
  scopeKey: scope === 'CAMPAIGN' ? 'campaign:campaign-1' : scope === 'BRAND' ? 'brand:brand-1' : 'all',
  campaignId: scope === 'CAMPAIGN' ? 'campaign-1' : null,
  brandId: scope === 'BRAND' ? 'brand-1' : null,
});

describe('CalendarShareRepository', () => {
  let calendarShare: Record<string, ReturnType<typeof vi.fn>>;
  let post: Record<string, ReturnType<typeof vi.fn>>;
  let repository: CalendarShareRepository;

  beforeEach(() => {
    calendarShare = {
      findUnique: vi.fn(),
      upsert: vi.fn(),
      updateMany: vi.fn(),
    };
    post = { findMany: vi.fn(), updateMany: vi.fn() };
    repository = new CalendarShareRepository({ model: { calendarShare, post } } as any);
  });

  it('resolves only enabled and unexpired tokens', async () => {
    calendarShare.findUnique.mockResolvedValue({ enabled: true, expiresAt: new Date(Date.now() + 1000) });
    await expect(repository.findActiveByToken('token', new Date())).resolves.toMatchObject({ enabled: true });
    expect(calendarShare.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { token: 'token' } }));

    calendarShare.findUnique.mockResolvedValue({ enabled: false, expiresAt: new Date(Date.now() + 1000) });
    await expect(repository.findActiveByToken('token', new Date())).resolves.toBeNull();
    calendarShare.findUnique.mockResolvedValue({ enabled: true, expiresAt: new Date(Date.now() - 1000) });
    await expect(repository.findActiveByToken('token', new Date())).resolves.toBeNull();
  });

  it.each(['CAMPAIGN', 'BRAND', 'ALL'] as const)('scopes public %s posts to the organization and allows channelless drafts', async (scope) => {
    post.findMany.mockResolvedValue([]);
    await repository.listPublicPosts(target(scope), new Date('2026-12-07'), new Date('2026-12-14'));
    const query = post.findMany.mock.calls[0][0];
    expect(query.where).toMatchObject({
      organizationId: 'org-1',
      deletedAt: null,
      parentPostId: null,
      OR: [
        { integrationId: null },
        { integration: { deletedAt: null, organizationId: 'org-1' } },
      ],
      ...(scope === 'CAMPAIGN' ? { campaignId: 'campaign-1' } : {}),
      ...(scope === 'BRAND' ? { brandId: 'brand-1' } : {}),
    });
    expect(query.take).toBe(PAGE_SIZE);
    expect(query.orderBy).toEqual({ id: 'asc' });
    expect(query.select.integration.select).not.toHaveProperty('token');
    expect(query.select.integration.select).not.toHaveProperty('refreshToken');
    expect(query.select).not.toHaveProperty('settings');
    expect(query.select).not.toHaveProperty('error');
  });

  it('pages through the whole window instead of dropping posts beyond the first page', async () => {
    const start = new Date('2026-12-07T00:00:00.000Z');
    const end = new Date('2026-12-14T00:00:00.000Z');
    const page = (from: number, count: number) => Array.from({ length: count }, (_, index) => ({
      id: `post-${String(from + index).padStart(4, '0')}`,
      publishDate: new Date(start.getTime() + (from + index) * 1000),
    }));
    post.findMany
      .mockResolvedValueOnce(page(0, PAGE_SIZE))
      .mockResolvedValueOnce(page(PAGE_SIZE, 1));

    const posts = await repository.listPublicPosts(target('ALL'), start, end);

    expect(posts).toHaveLength(PAGE_SIZE + 1);
    expect(post.findMany).toHaveBeenCalledTimes(2);
    expect(post.findMany.mock.calls[0][0].where.publishDate).toEqual({ gte: start, lte: end });
    expect(post.findMany.mock.calls[1][0].where.id).toEqual({ gt: 'post-0999' });
    expect(post.findMany.mock.calls[1][0].where.publishDate).toEqual({ gte: start, lte: end });
  });

  it('restores publish-date order after paging by id', async () => {
    const start = new Date('2026-12-07T00:00:00.000Z');
    const end = new Date('2026-12-14T00:00:00.000Z');
    post.findMany
      .mockResolvedValueOnce(Array.from({ length: PAGE_SIZE }, (_, index) => ({
        id: `post-${String(index).padStart(4, '0')}`,
        publishDate: new Date(start.getTime() + (PAGE_SIZE - index) * 60000),
      })))
      .mockResolvedValueOnce([{ id: 'post-1000', publishDate: start }]);

    const posts = await repository.listPublicPosts(target('ALL'), start, end);

    expect(posts[0].id).toBe('post-1000');
    const times = posts.map((post) => post.publishDate?.getTime() ?? 0);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it('limits review candidates to pending campaign drafts', async () => {
    post.findMany.mockResolvedValue([]);
    await repository.listPendingReviewPosts(target('ALL'));
    expect(post.findMany.mock.calls[0][0].where).toMatchObject({
      organizationId: 'org-1',
      campaignId: { not: null },
      state: 'DRAFT',
      approvalStatus: 'pending',
      deletedAt: null,
      OR: [
        { integrationId: null },
        { integration: { deletedAt: null, organizationId: 'org-1' } },
      ],
    });
    expect(post.findMany.mock.calls[0][0].select).toMatchObject({
      id: true,
      campaignId: true,
      campaign: { select: { name: true } },
    });
  });

  it('atomically approves only a pending draft and records the client', async () => {
    const now = new Date();
    post.updateMany.mockResolvedValue({ count: 1 });
    await repository.transitionReview(target('CAMPAIGN'), 'post-1', 'approve', 'Client', null, now);
    const query = post.updateMany.mock.calls[0][0];
    expect(query.where).toMatchObject({
      id: 'post-1', organizationId: 'org-1', campaignId: 'campaign-1', state: 'DRAFT', approvalStatus: 'pending',
      OR: [
        { integrationId: null },
        { integration: { deletedAt: null, organizationId: 'org-1' } },
      ],
    });
    expect(query.data).toMatchObject({
      approvalStatus: 'approved', approvedById: null, approvedAt: null,
      clientApprovedBy: 'Client', clientApprovedAt: now, clientChangesRequestedBy: null,
    });
  });

  it('atomically records request changes without an internal approver', async () => {
    const now = new Date();
    post.updateMany.mockResolvedValue({ count: 1 });
    await repository.transitionReview(target('ALL'), 'post-1', 'request-changes', 'Client', 'Revise', now);
    const query = post.updateMany.mock.calls[0][0];
    expect(query.where).toMatchObject({
      OR: [
        { integrationId: null },
        { integration: { deletedAt: null, organizationId: 'org-1' } },
      ],
    });
    expect(query.data).toMatchObject({
      approvalStatus: 'rejected', approvedById: null, approvedAt: null,
      clientChangesRequestedBy: 'Client', clientChangesRequestedAt: now,
      clientChangeNote: 'Revise', clientApprovedBy: null, clientApprovedAt: null,
    });
  });

  it('upserts one link per derived scope and disables through org scope', async () => {
    calendarShare.upsert.mockResolvedValue({});
    calendarShare.findUnique.mockResolvedValue({});
    const data = { token: 'token', enabled: true, approvalsEnabled: true, expiresAt: new Date() };
    await repository.saveShare(target('BRAND'), data);
    expect(calendarShare.upsert.mock.calls[0][0].where).toEqual({
      organizationId_scopeKey: { organizationId: 'org-1', scopeKey: 'brand:brand-1' },
    });

    await repository.disableShare('org-1', 'brand:brand-1');
    expect(calendarShare.updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', scopeKey: 'brand:brand-1' },
      data: { enabled: false },
    });
  });
});
