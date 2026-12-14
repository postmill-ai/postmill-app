import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CampaignNoteRepository } from './campaign-note.repository';

function makePrisma(overrides: any = {}) {
  const campaignNote = {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
    ...overrides.campaignNote,
  };
  const campaignNoteReaction = {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    ...overrides.campaignNoteReaction,
  };
  const model = {
    campaignNote,
    campaignNoteReaction,
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'note-1' }]),
    $transaction: vi.fn(async (fn: any) => fn(model)),
    ...overrides.model,
  };
  return { model, campaignNote, campaignNoteReaction };
}

function makeRepo(overrides: any = {}) {
  const { model } = makePrisma(overrides);
  return new CampaignNoteRepository(model as any);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('CampaignNoteRepository — updateContent', () => {
  it('stores the revised mention ids with the edited content', async () => {
    const { model, campaignNote } = makePrisma();
    const repo = new CampaignNoteRepository(model as any);

    await repo.updateContent('note-1', 'org-1', '<p>edited</p>', ['user-2']);

    expect(campaignNote.updateMany).toHaveBeenCalledWith({
      where: { id: 'note-1', organizationId: 'org-1', deletedAt: null },
      data: {
        content: '<p>edited</p>',
        mentions: ['user-2'],
        editedAt: expect.any(Date),
      },
    });
  });
});

describe('CampaignNoteRepository — toggleReaction (M-04)', () => {
  it('throws when the note does not exist in the org', async () => {
    const { model, campaignNoteReaction } = makePrisma();
    model.$queryRaw.mockResolvedValue([]);
    const repo = new CampaignNoteRepository(model as any);

    await expect(
      repo.toggleReaction('note-1', 'user-1', '👍', 'org-1'),
    ).rejects.toThrow('Note not found');
    expect(campaignNoteReaction.findUnique).not.toHaveBeenCalled();
    expect(campaignNoteReaction.create).not.toHaveBeenCalled();
    expect(campaignNoteReaction.delete).not.toHaveBeenCalled();
  });

  it('locks the note row before reading the reaction', async () => {
    const { model, campaignNoteReaction } = makePrisma();
    campaignNoteReaction.findUnique.mockResolvedValue(null);

    const repo = new CampaignNoteRepository(model as any);
    await repo.toggleReaction('note-1', 'user-1', '👍', 'org-1');

    expect(model.$queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...params] = model.$queryRaw.mock.calls[0];
    expect(strings.join('?')).toContain('FOR UPDATE');
    expect(params).toEqual(['note-1', 'org-1']);
    expect(model.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      campaignNoteReaction.findUnique.mock.invocationCallOrder[0],
    );
  });

  it('deletes an existing reaction and returns reacted:false atomically', async () => {
    const { model, campaignNoteReaction } = makePrisma();
    campaignNoteReaction.findUnique.mockResolvedValue({ id: 'reaction-1' });

    const repo = new CampaignNoteRepository(model as any);
    const result = await repo.toggleReaction('note-1', 'user-1', '👍', 'org-1');

    expect(model.$transaction).toHaveBeenCalledTimes(1);
    expect(model.$queryRaw).toHaveBeenCalledTimes(1);
    expect(campaignNoteReaction.findUnique).toHaveBeenCalledWith({
      where: { noteId_userId_emoji: { noteId: 'note-1', userId: 'user-1', emoji: '👍' } },
    });
    expect(campaignNoteReaction.delete).toHaveBeenCalledWith({
      where: { id: 'reaction-1' },
    });
    expect(campaignNoteReaction.create).not.toHaveBeenCalled();
    expect(result).toEqual({ reacted: false });
  });

  it('creates a reaction and returns reacted:true atomically', async () => {
    const { model, campaignNoteReaction } = makePrisma();
    campaignNoteReaction.findUnique.mockResolvedValue(null);

    const repo = new CampaignNoteRepository(model as any);
    const result = await repo.toggleReaction('note-1', 'user-1', '👍', 'org-1');

    expect(model.$transaction).toHaveBeenCalledTimes(1);
    expect(model.$queryRaw).toHaveBeenCalledTimes(1);
    expect(campaignNoteReaction.create).toHaveBeenCalledWith({
      data: { noteId: 'note-1', userId: 'user-1', emoji: '👍' },
    });
    expect(campaignNoteReaction.delete).not.toHaveBeenCalled();
    expect(result).toEqual({ reacted: true });
  });
});
