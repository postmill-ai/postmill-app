import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./org-import-archive', async (importOriginal) => ({
  ...(await importOriginal()),
  readOrgDomainRows: vi.fn(async () => []),
}));

import { readOrgDomainRows } from './org-import-archive';
import { OrgImportService } from './org-import.service';

const makeService = () => {
  const createManyModel = vi.fn(async (_tx: any, _model: string, _data: any[]) => undefined);
  const service = new OrgImportService(
    {} as any,
    { createManyModel } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { service, createManyModel };
};

const extraction = { manifest: { schema: 'postmill.org-export.v1.1', assets: {} } } as any;

const makeMaps = (model: string, sourceIds: string[]) => ({
  organizationId: 'dest-org',
  defaultLocalProviderId: null,
  ids: {
    CampaignNoteReaction: new Map(model === 'CampaignNoteReaction' ? sourceIds.map((id) => [id, `dest-${id}`]) : []),
    DesignerRecentOpen: new Map(model === 'DesignerRecentOpen' ? sourceIds.map((id) => [id, `dest-${id}`]) : []),
    CommsUserLink: new Map(model === 'CommsUserLink' ? sourceIds.map((id) => [id, `dest-${id}`]) : []),
    CampaignNote: new Map([['src-note-1', 'note-1']]),
    Design: new Map([
      ['src-design-1', 'design-1'],
      ['src-design-2', 'design-2'],
    ]),
    DesignTemplate: new Map([['src-template-1', 'template-1']]),
    CommsProviderConfig: new Map([['src-config-1', 'config-1']]),
  },
  roles: new Map(),
  systemRoles: new Map(),
  permissions: new Map(),
  users: new Map([
    ['src-owner', 'dest-owner'],
    ['src-member-a', 'dest-owner'],
    ['src-member-b', 'dest-owner'],
  ]),
  files: new Map(),
  paths: new Map(),
  strictFontMapping: true,
  videoFileIds: [],
  ownerId: 'dest-owner',
  ownerEmail: 'owner@example.test',
} as any);

const importedRows = (createManyModel: ReturnType<typeof makeService>['createManyModel'], model: string) =>
  createManyModel.mock.calls
    .filter(([, name]) => name === model)
    .flatMap(([, , data]) => data);

describe('OrgImportService user-keyed unique rows', () => {
  beforeEach(() => {
    vi.mocked(readOrgDomainRows).mockReset();
    vi.mocked(readOrgDomainRows).mockResolvedValue([]);
  });

  it('collapses two members reacting to one note with the same emoji into one reaction', async () => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'CampaignNoteReaction') {
        return [
          { id: 'src-reaction-a', noteId: 'src-note-1', userId: 'src-member-a', emoji: '🎉' },
          { id: 'src-reaction-b', noteId: 'src-note-1', userId: 'src-member-b', emoji: '🎉' },
          { id: 'src-reaction-c', noteId: 'src-note-1', userId: 'src-member-b', emoji: '👍' },
        ] as any;
      }
      return [] as any;
    });
    const { service, createManyModel } = makeService();
    const maps = makeMaps('CampaignNoteReaction', ['src-reaction-a', 'src-reaction-b', 'src-reaction-c']);

    await expect((service as any)._importModel({} as any, 'CampaignNoteReaction', extraction, maps, new Map()))
      .resolves.toEqual({ collapsed: 1, skipped: 0 });

    const reactions = importedRows(createManyModel, 'campaignNoteReaction');
    expect(reactions).toHaveLength(2);
    expect(reactions.map((row) => row.emoji)).toEqual(['🎉', '👍']);
    expect(reactions.every((row) => row.userId === 'dest-owner')).toBe(true);
  });

  it('collapses two members opening the same design into one recent open and keeps other rows', async () => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'DesignerRecentOpen') {
        return [
          { id: 'src-open-a', organizationId: 'src-org', userId: 'src-member-a', designId: 'src-design-1' },
          { id: 'src-open-b', organizationId: 'src-org', userId: 'src-member-b', designId: 'src-design-1' },
          { id: 'src-open-c', organizationId: 'src-org', userId: 'src-member-b', designId: 'src-design-2' },
          { id: 'src-open-d', organizationId: 'src-org', userId: 'src-owner', templateId: 'src-template-1' },
        ] as any;
      }
      return [] as any;
    });
    const { service, createManyModel } = makeService();
    const maps = makeMaps('DesignerRecentOpen', ['src-open-a', 'src-open-b', 'src-open-c', 'src-open-d']);

    await expect((service as any)._importModel({} as any, 'DesignerRecentOpen', extraction, maps, new Map()))
      .resolves.toEqual({ collapsed: 1, skipped: 0 });

    const opens = importedRows(createManyModel, 'designerRecentOpen');
    expect(opens).toHaveLength(3);
    expect(opens.map((row) => row.designId ?? row.templateId)).toEqual(['design-1', 'design-2', 'template-1']);
  });

  it('skips chat links instead of binding collapsed members to the owner', async () => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'CommsUserLink') {
        return [
          {
            id: 'src-link-owner',
            organizationId: 'src-org',
            configId: 'src-config-1',
            userId: 'src-owner',
            externalUserId: 'owner-chat-id',
            categories: {},
          },
          {
            id: 'src-link-member',
            organizationId: 'src-org',
            configId: 'src-config-1',
            userId: 'src-member-a',
            externalUserId: 'member-chat-id',
            categories: {},
          },
        ] as any;
      }
      return [] as any;
    });
    const { service, createManyModel } = makeService();
    const maps = makeMaps('CommsUserLink', ['src-link-owner', 'src-link-member']);

    await expect((service as any)._importModel({} as any, 'CommsUserLink', extraction, maps, new Map()))
      .resolves.toEqual({ collapsed: 0, skipped: 2 });

    expect(importedRows(createManyModel, 'commsUserLink')).toHaveLength(0);
  });

  it('imports archives that predate the colliding domains without inserting rows', async () => {
    const { service, createManyModel } = makeService();
    const maps = makeMaps('CommsUserLink', []);

    await (service as any)._importModel({} as any, 'CommsUserLink', extraction, maps, new Map());
    await (service as any)._importModel({} as any, 'CampaignNoteReaction', extraction, maps, new Map());
    await (service as any)._importModel({} as any, 'DesignerRecentOpen', extraction, maps, new Map());

    expect(createManyModel).not.toHaveBeenCalled();
  });
});
