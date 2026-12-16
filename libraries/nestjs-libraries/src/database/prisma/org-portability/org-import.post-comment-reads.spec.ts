import { describe, expect, it, vi } from 'vitest';

vi.mock('./org-import-archive', async (importOriginal) => ({
  ...(await importOriginal()),
  readOrgDomainRows: vi.fn(async () => []),
}));

import { readOrgDomainRows } from './org-import-archive';
import { OrgImportService } from './org-import.service';

const makeService = () => {
  const createManyModel = vi.fn(async (_tx: any, _model: string, _data: any[]) => undefined);
  const repository = { createManyModel };
  return {
    service: new OrgImportService(
      {} as any,
      repository as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    ),
    createManyModel,
  };
};

const extraction = { manifest: { schema: 'postmill.org-export.v1.1', assets: {} } } as any;

const maps = {
  ownerId: 'dest-owner',
  users: new Map([
    ['src-member-a', 'dest-owner'],
    ['src-member-b', 'dest-owner'],
  ]),
  ids: {
    Post: new Map([['src-post-1', 'post-1']]),
    Notifications: new Map(),
  },
} as any;

describe('OrgImportService post comment read rows', () => {
  it('collapses members that map to the same user and keeps the earliest read state', async () => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'postCommentRead') {
        return [
          {
            postId: 'src-post-1',
            userId: 'src-member-a',
            lastReadAt: '2026-01-02T00:00:00.000Z',
            lastReadCount: 5,
          },
          {
            postId: 'src-post-1',
            userId: 'src-member-b',
            lastReadAt: '2026-01-01T00:00:00.000Z',
            lastReadCount: 9,
          },
        ] as any;
      }
      return [] as any;
    });
    const { service, createManyModel } = makeService();

    await (service as any)._importRelations({} as any, extraction, maps);

    const commentReadRows = createManyModel.mock.calls
      .filter(([, model]) => model === 'postCommentRead')
      .flatMap(([, , data]) => data);

    expect(commentReadRows).toHaveLength(1);
    expect(commentReadRows[0]).toMatchObject({
      postId: 'post-1',
      userId: 'dest-owner',
      lastReadAt: new Date('2026-01-01T00:00:00.000Z'),
      lastReadCount: 9,
    });
  });
});
