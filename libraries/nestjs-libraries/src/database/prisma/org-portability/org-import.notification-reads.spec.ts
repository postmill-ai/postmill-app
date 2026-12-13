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
    Notifications: new Map([
      ['src-n1', 'n1'],
      ['src-n2', 'n2'],
      ['src-n3', 'n3'],
    ]),
  },
} as any;

describe('OrgImportService notification delivery rows', () => {
  it('collapses duplicate recipient rows and delivers unrowed notifications to the owner', async () => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'notificationRead') {
        return [
          { notificationId: 'src-n1', userId: 'src-member-a', readAt: '2026-01-01T00:00:00.000Z' },
          { notificationId: 'src-n1', userId: 'src-member-b', readAt: null },
          { notificationId: 'src-n2', userId: 'src-member-a', readAt: null },
        ] as any;
      }
      return [] as any;
    });
    const { service, createManyModel } = makeService();

    await (service as any)._importRelations({} as any, extraction, maps);

    const notificationReadRows = createManyModel.mock.calls
      .filter(([, model]) => model === 'notificationRead')
      .flatMap(([, , data]) => data);

    expect(notificationReadRows.map((row) => [row.notificationId, row.userId])).toEqual([
      ['n1', 'dest-owner'],
      ['n2', 'dest-owner'],
      ['n3', 'dest-owner'],
    ]);
    expect(notificationReadRows[0].readAt).toEqual(new Date('2026-01-01T00:00:00.000Z'));
    expect(notificationReadRows[1].readAt).toBeUndefined();
    expect(notificationReadRows[2].readAt).toBeUndefined();
    expect(
      new Set(notificationReadRows.map((row) => `${row.notificationId}:${row.userId}`)).size,
    ).toBe(3);
  });
});
