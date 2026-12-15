import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// CommsConfigService imports these at module load; keep the spec hermetic.
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
}));
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: vi.fn(),
}));

import { CommsConfigService } from './comms-config.service';
import { CommsConfigRepository } from './comms-config.repository';
import { OrgProviderConfigService } from '@postmill-ai/nestjs-libraries/database/prisma/provider-configs/org-provider-config.service';
import { TelegramBotTokenConflictRepository } from '@postmill-ai/nestjs-libraries/database/prisma/provider-configs/telegram-bot-token-conflict.repository';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';

const ORG_1 = 'org-1';
const ORG_2 = 'org-2';

const COMMS_BOT = 'own-chat-bot';
const CHANNEL_BOT = 'chan-bot';

const encryption = {
  encrypt: vi.fn((value: string) => `enc:${value}`),
  decrypt: vi.fn((value: string) =>
    value.startsWith('enc:') ? value.slice(4) : value,
  ),
};

// The real repository is wired to this fake Prisma: it must see exactly the
// rows each side owns, because the bug was checking the wrong table.
const channelRows: Array<{ clientId: string }> = [];
const commsRows: Array<{ credentials: string }> = [];
const prisma = {
  orgProviderConfiguration: {
    findMany: vi.fn(async () => channelRows),
  },
  commsProviderConfig: {
    findMany: vi.fn(async () => commsRows),
  },
};

function buildWiring() {
  const conflicts = new TelegramBotTokenConflictRepository(
    prisma as any,
    encryption as any,
  );

  const orgRepository = {
    create: vi.fn(async (orgId: string, data: any) => ({
      id: 'cfg-1',
      organizationId: orgId,
      identifier: data.identifier,
      name: data.name,
      version: data.version,
      enabled: data.enabled,
      clientId: data.clientId ?? null,
      clientSecret: null,
      additionalConfig: null,
      redirectUri: null,
      scopes: null,
      setupNotes: null,
      vpnSelection: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
    getById: vi.fn().mockResolvedValue(null),
    updateById: vi.fn(),
    getByOrg: vi.fn().mockResolvedValue([]),
  };
  const orgResolution = {
    latestActiveVersion: vi.fn().mockReturnValue('v1'),
    resolveWriteVersion: vi.fn((_d: string, _p: string, v?: string) => v ?? 'v1'),
    resolveProvider: vi.fn().mockReturnValue(undefined),
    invalidate: vi.fn(),
  };
  const orgService = new OrgProviderConfigService(
    orgRepository as any,
    encryption as unknown as EncryptionService,
    { listEnabledRegions: vi.fn().mockResolvedValue([]) } as any,
    orgResolution as unknown as ProviderResolutionService,
    { record: vi.fn() } as unknown as AuditService,
    conflicts,
  );

  const adapter = {
    name: 'telegram',
    capabilities: { webhookRegistration: true },
    registerWebhook: vi.fn().mockResolvedValue(undefined),
    unregisterWebhook: vi.fn().mockResolvedValue(undefined),
    testConnection: vi.fn().mockResolvedValue({ ok: true }),
  };
  const commsRepository = {
    getByOrg: vi.fn().mockResolvedValue([]),
    getByIdentifier: vi.fn().mockResolvedValue(null),
    upsert: vi.fn(async (orgId: string, identifier: string, data: any) => ({
      id: 'comms-1',
      organizationId: orgId,
      identifier,
      ...data,
    })),
    delete: vi.fn(),
  };
  const commsResolution = {
    listManifests: vi.fn().mockReturnValue([]),
    resolveComms: vi.fn().mockReturnValue(adapter),
    resolveWriteVersion: vi.fn().mockReturnValue('v1'),
    invalidate: vi.fn(),
  };
  const commsService = new CommsConfigService(
    commsRepository as unknown as CommsConfigRepository,
    encryption as unknown as EncryptionService,
    commsResolution as unknown as ProviderResolutionService,
    { record: vi.fn() } as unknown as AuditService,
    { getDecryptedConfigs: vi.fn().mockResolvedValue([]) } as any,
    conflicts,
  );

  return { conflicts, orgService, commsService };
}

describe('Telegram bot-token conflict wiring (KAN-911)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_BACKEND_URL = 'https://backend.example';
    delete process.env.TELEGRAM_TOKEN;
    delete process.env.TELEGRAM_COMMS_TOKEN;
    channelRows.splice(0, channelRows.length, {
      clientId: `enc:${CHANNEL_BOT}`,
    });
    commsRows.splice(0, commsRows.length, {
      credentials: `enc:${JSON.stringify({ botToken: COMMS_BOT })}`,
    });
  });

  afterEach(() => {
    delete process.env.TELEGRAM_TOKEN;
    delete process.env.TELEGRAM_COMMS_TOKEN;
  });

  it('A. refuses a comms save of a token another org uses as a channel bot', async () => {
    const { commsService } = buildWiring();

    const error = await commsService
      .upsert(ORG_1, 'telegram', { credentials: { botToken: CHANNEL_BOT } })
      .catch((err) => err);

    expect(error.getStatus()).toBe(400);
    expect(error.getResponse()).toMatchObject({
      code: 'telegram_bot_in_use_by_channel',
    });
  });

  it('B. re-saving your own chat token is allowed', async () => {
    const { commsService } = buildWiring();

    await expect(
      commsService.upsert(ORG_1, 'telegram', {
        credentials: { botToken: COMMS_BOT },
      }),
    ).resolves.toMatchObject({ identifier: 'telegram' });
  });

  it('C. two channels may share a bot (channel-vs-channel is allowed)', async () => {
    const { orgService } = buildWiring();

    await expect(
      orgService.createConfig(ORG_2, {
        identifier: 'telegram',
        name: 'Second Telegram channel',
        enabled: false,
        clientId: CHANNEL_BOT,
      }),
    ).resolves.toMatchObject({ identifier: 'telegram' });
  });

  it('D. refuses a channel save of a token used for chat by any org', async () => {
    const { orgService } = buildWiring();

    const error = await orgService
      .createConfig(ORG_2, {
        identifier: 'telegram',
        name: 'Conflicting Telegram channel',
        enabled: false,
        clientId: COMMS_BOT,
      })
      .catch((err) => err);

    expect(error.getStatus()).toBe(400);
    expect(error.getResponse()).toMatchObject({
      code: 'telegram_bot_in_use_by_comms',
    });
  });

  it('E. the platform chat bot can connect a second org when no channel uses it', async () => {
    process.env.TELEGRAM_COMMS_TOKEN = COMMS_BOT;
    const { commsService } = buildWiring();

    await expect(
      commsService.platformConnect(ORG_2, 'telegram'),
    ).resolves.toMatchObject({ ok: true });
    expect(prisma.orgProviderConfiguration.findMany).toHaveBeenCalled();
  });
});
