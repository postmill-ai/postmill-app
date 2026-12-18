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
  organizationId: 'dest-org',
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
  it('collapses read markers onto the owner and leaves unrowed notifications unread via legacy visibility', async () => {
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
    ]);
    expect(notificationReadRows[0].readAt).toEqual(new Date('2026-01-01T00:00:00.000Z'));
    expect(notificationReadRows[0].deletedAt).toBeUndefined();
  });

  it.each([
    [
      'deleted before live',
      [
        {
          notificationId: 'src-n1',
          userId: 'src-member-a',
          readAt: '2026-01-02T00:00:00.000Z',
          deletedAt: '2026-01-03T00:00:00.000Z',
        },
        {
          notificationId: 'src-n1',
          userId: 'src-member-b',
          readAt: '2026-01-02T00:00:00.000Z',
        },
      ],
    ],
    [
      'live before deleted',
      [
        {
          notificationId: 'src-n1',
          userId: 'src-member-a',
          readAt: '2026-01-02T00:00:00.000Z',
        },
        {
          notificationId: 'src-n1',
          userId: 'src-member-b',
          readAt: '2026-01-02T00:00:00.000Z',
          deletedAt: '2026-01-03T00:00:00.000Z',
        },
      ],
    ],
  ])('keeps a collapsed legacy notification read when any recipient kept it live (%s)', async (_label, rows) => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'notificationRead') return rows as any;
      return [] as any;
    });
    const { service, createManyModel } = makeService();

    await (service as any)._importRelations({} as any, extraction, maps);

    const notificationReadRows = createManyModel.mock.calls
      .filter(([, model]) => model === 'notificationRead')
      .flatMap(([, , data]) => data);

    expect(notificationReadRows).toHaveLength(1);
    expect(notificationReadRows[0]).toMatchObject({
      notificationId: 'n1',
      userId: 'dest-owner',
      readAt: new Date('2026-01-02T00:00:00.000Z'),
      deletedAt: undefined,
    });
  });

  it('keeps a collapsed legacy notification read visible when another recipient has only an unread row', async () => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'notificationRead') {
        return [
          {
            notificationId: 'src-n1',
            userId: 'src-member-a',
            readAt: '2026-01-02T00:00:00.000Z',
            deletedAt: '2026-01-03T00:00:00.000Z',
          },
          {
            notificationId: 'src-n1',
            userId: 'src-member-b',
            readAt: null,
            deletedAt: null,
          },
        ] as any;
      }
      return [] as any;
    });
    const { service, createManyModel } = makeService();

    await (service as any)._importRelations({} as any, extraction, maps);

    const notificationReadRows = createManyModel.mock.calls
      .filter(([, model]) => model === 'notificationRead')
      .flatMap(([, , data]) => data);

    expect(notificationReadRows).toHaveLength(1);
    expect(notificationReadRows[0]).toMatchObject({
      notificationId: 'n1',
      userId: 'dest-owner',
      readAt: new Date('2026-01-02T00:00:00.000Z'),
      deletedAt: undefined,
    });
  });

  it('retains a collapsed legacy read tombstone when every recipient deleted it', async () => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'notificationRead') {
        return [
          {
            notificationId: 'src-n1',
            userId: 'src-member-a',
            readAt: '2026-01-02T00:00:00.000Z',
            deletedAt: '2026-01-03T00:00:00.000Z',
          },
          {
            notificationId: 'src-n1',
            userId: 'src-member-b',
            readAt: '2026-01-04T00:00:00.000Z',
            deletedAt: '2026-01-05T00:00:00.000Z',
          },
        ] as any;
      }
      return [] as any;
    });
    const { service, createManyModel } = makeService();

    await (service as any)._importRelations({} as any, extraction, maps);

    const notificationReadRows = createManyModel.mock.calls
      .filter(([, model]) => model === 'notificationRead')
      .flatMap(([, , data]) => data);

    expect(notificationReadRows).toHaveLength(1);
    expect(notificationReadRows[0]).toMatchObject({
      notificationId: 'n1',
      userId: 'dest-owner',
      readAt: new Date('2026-01-02T00:00:00.000Z'),
      deletedAt: new Date('2026-01-03T00:00:00.000Z'),
    });
  });

  it('round-trips delivery tombstones and collapses recipient state onto the owner', async () => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'notificationDelivery') {
        return [
          {
            id: 'src-d1',
            notificationId: 'src-n1',
            userId: 'src-member-a',
            readAt: '2026-01-02T00:00:00.000Z',
            deletedAt: '2026-01-03T00:00:00.000Z',
          },
          {
            id: 'src-d2',
            notificationId: 'src-n2',
            userId: 'src-member-a',
            readAt: null,
            deletedAt: null,
          },
          {
            id: 'src-d3',
            notificationId: 'src-n2',
            userId: 'src-member-b',
            readAt: '2026-01-04T00:00:00.000Z',
            deletedAt: '2026-01-05T00:00:00.000Z',
          },
        ] as any;
      }
      return [] as any;
    });
    const { service, createManyModel } = makeService();

    await (service as any)._importRelations({} as any, extraction, maps);

    const deliveryRows = createManyModel.mock.calls
      .filter(([, model]) => model === 'notificationDelivery')
      .flatMap(([, , data]) => data);

    expect(deliveryRows).toHaveLength(2);
    expect(deliveryRows[0]).toMatchObject({
      notificationId: 'n1',
      userId: 'dest-owner',
      readAt: new Date('2026-01-02T00:00:00.000Z'),
      deletedAt: new Date('2026-01-03T00:00:00.000Z'),
    });
    // One live recipient keeps the collapsed notification visible; read state survives.
    expect(deliveryRows[1]).toMatchObject({
      notificationId: 'n2',
      userId: 'dest-owner',
      readAt: new Date('2026-01-04T00:00:00.000Z'),
      deletedAt: undefined,
    });
  });

  it('preserves recipientScoped when mapping imported notifications', () => {
    const { service } = makeService();

    const row = (service as any)._mapRow(
      'Notifications',
      {
        id: 'src-n1',
        organizationId: 'src-org',
        type: 'general',
        content: 'Scoped notice',
        recipientScoped: true,
      },
      maps,
      new Map()
    );

    expect(row.recipientScoped).toBe(true);
  });
});
