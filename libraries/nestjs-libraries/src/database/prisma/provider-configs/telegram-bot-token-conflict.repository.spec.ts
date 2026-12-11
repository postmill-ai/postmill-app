import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TelegramBotTokenConflictRepository } from './telegram-bot-token-conflict.repository';

const encryption = {
  encrypt: vi.fn((v: string) => `enc:${v}`),
  decrypt: vi.fn((v: string) => v.replace(/^enc:/, '')),
};

const prisma = {
  commsProviderConfig: { findMany: vi.fn() },
  orgProviderConfiguration: { findMany: vi.fn() },
};

describe('TelegramBotTokenConflictRepository', () => {
  let repository: TelegramBotTokenConflictRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma.commsProviderConfig.findMany.mockResolvedValue([]);
    prisma.orgProviderConfiguration.findMany.mockResolvedValue([]);
    repository = new TelegramBotTokenConflictRepository(
      prisma as any,
      encryption as any,
    );
  });

  it('decrypts comms credentials and matches a channel bot token used by another org', async () => {
    prisma.commsProviderConfig.findMany.mockResolvedValue([
      { credentials: `enc:${JSON.stringify({ botToken: 'other-bot' })}` },
      { credentials: `enc:${JSON.stringify({ botToken: 'shared-bot' })}` },
    ]);

    await expect(
      repository.isTelegramChannelBotTokenUsedByComms('shared-bot'),
    ).resolves.toBe(true);
    expect(encryption.decrypt).toHaveBeenCalledTimes(2);
  });

  it('never filters on the ciphertext (only identifier is queried)', async () => {
    await repository.isTelegramChannelBotTokenUsedByComms('shared-bot');

    const query = prisma.commsProviderConfig.findMany.mock.calls[0][0];
    expect(query.where).toEqual({ identifier: 'telegram' });
    expect(JSON.stringify(query)).not.toContain('shared-bot');
  });

  it('matches a comms bot token used as a channel bot by another org', async () => {
    prisma.orgProviderConfiguration.findMany.mockResolvedValue([
      { clientId: 'enc:chat-bot' },
    ]);

    await expect(
      repository.isTelegramCommsBotTokenUsedByChannel('chat-bot'),
    ).resolves.toBe(true);
    expect(prisma.orgProviderConfiguration.findMany).toHaveBeenCalledWith({
      where: { identifier: 'telegram' },
      select: { clientId: true },
    });
  });

  it('returns false for empty input and for rows it cannot decrypt', async () => {
    prisma.orgProviderConfiguration.findMany.mockResolvedValue([
      { clientId: 'enc:chat-bot' },
    ]);
    encryption.decrypt.mockImplementationOnce(() => {
      throw new Error('bad ciphertext');
    });

    await expect(
      repository.isTelegramCommsBotTokenUsedByChannel('chat-bot'),
    ).resolves.toBe(false);
    await expect(
      repository.isTelegramCommsBotTokenUsedByChannel('   '),
    ).resolves.toBe(false);
  });
});
