import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: vi.fn(function () {
    return { model: {} };
  }),
  PrismaTransaction: vi.fn(function () {
    return { model: {} };
  }),
}));

import { PrismaRepository, PrismaTransaction } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { IntegrationRepository } from './integration.repository';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';

describe('IntegrationRepository', () => {
  let repository: IntegrationRepository;
  let mockIntegration: Record<string, ReturnType<typeof vi.fn>>;
  let mockPosts: Record<string, ReturnType<typeof vi.fn>>;
  let mockPlugs: Record<string, ReturnType<typeof vi.fn>>;
  let mockSubscription: Record<string, ReturnType<typeof vi.fn>>;
  let mockQueryRaw: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();

    mockIntegration = {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      update: vi.fn().mockResolvedValue({ id: 'int-1' }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    };

    mockPosts = {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    };

    mockSubscription = {
      findFirst: vi.fn().mockResolvedValue(null),
    };

    mockPlugs = {
      findFirst: vi.fn().mockResolvedValue(null),
    };

    const integrationRepo = new (PrismaRepository as any)();
    integrationRepo.model = { integration: mockIntegration };

    const postsRepo = new (PrismaRepository as any)();
    postsRepo.model = { post: mockPosts };

    const plugsRepo = new (PrismaRepository as any)();
    plugsRepo.model = { plugs: mockPlugs };

    const mentionsRepo = new (PrismaRepository as any)();
    mentionsRepo.model = { mentions: {} };

    mockQueryRaw = vi.fn().mockResolvedValue([]);
    const tx = {
      integration: mockIntegration,
      post: mockPosts,
      subscription: mockSubscription,
      $queryRaw: mockQueryRaw,
    };
    const transactionRepo = new (PrismaTransaction as any)();
    transactionRepo.model = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) =>
        callback(tx)
      ),
    };

    repository = new IntegrationRepository(
      integrationRepo,
      postsRepo,
      plugsRepo,
      mentionsRepo,
      transactionRepo
    );
  });

  afterEach(() => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
  });

  describe('updateIntegration', () => {
    it('soft-deletes posts scoped to the organization when the integration is found', async () => {
      mockIntegration.findUnique.mockResolvedValue({ id: 'existing-id' });

      await repository.updateIntegration('int-1', {
        organizationId: 'org-1',
        internalId: 'internal-1',
      });

      expect(mockPosts.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            integrationId: 'int-1',
            organizationId: 'org-1',
          }),
          data: { deletedAt: expect.any(Date) },
        })
      );
    });

    it('does not soft-delete posts for a cross-org integration lookup', async () => {
      mockIntegration.findUnique.mockResolvedValue(null);

      await repository.updateIntegration('int-1', {
        organizationId: 'org-2',
        internalId: 'internal-1',
      });

      expect(mockPosts.updateMany).not.toHaveBeenCalled();
    });

    it('scopes both the duplicate soft-delete and the revival update by organizationId', async () => {
      mockIntegration.findUnique.mockResolvedValue({ id: 'existing-id' });

      await repository.updateIntegration('int-1', {
        organizationId: 'org-1',
        internalId: 'internal-1',
        name: 'Revived',
      });

      expect(mockIntegration.update).toHaveBeenCalledTimes(2);
      expect(mockIntegration.update).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'existing-id',
            organizationId: 'org-1',
          }),
          data: expect.objectContaining({ deletedAt: expect.any(Date) }),
        })
      );
      expect(mockIntegration.update).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'int-1',
            organizationId: 'org-1',
          }),
          data: expect.objectContaining({ name: 'Revived', disabled: false }),
        })
      );
    });

    it('scopes the revival update by organizationId when no duplicate exists', async () => {
      await repository.updateIntegration('int-1', {
        organizationId: 'org-1',
        internalId: 'internal-1',
        name: 'Updated',
      });

      expect(mockIntegration.update).toHaveBeenCalledTimes(1);
      expect(mockIntegration.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'int-1',
            organizationId: 'org-1',
          }),
          data: expect.objectContaining({ name: 'Updated', disabled: false }),
        })
      );
    });

    // Regression: a page save wrote the raw provider token here and every
    // reader (fixedDecryption) 500'd on the plaintext row.
    it('encrypts token and refreshToken before writing (v2: at rest)', async () => {
      await repository.updateIntegration('int-1', {
        organizationId: 'org-1',
        internalId: 'internal-1',
        token: 'plain-access-token',
        refreshToken: 'plain-refresh-token',
      } as any);

      const data = mockIntegration.update.mock.calls[0][0].data;
      expect(data.token).toMatch(/^v2:/);
      expect(data.token).not.toContain('plain-access-token');
      expect(data.refreshToken).toMatch(/^v2:/);
      expect(data.refreshToken).not.toContain('plain-refresh-token');
    });

    it('leaves token fields untouched when not provided', async () => {
      await repository.updateIntegration('int-1', {
        organizationId: 'org-1',
        internalId: 'internal-1',
        name: 'Updated',
      });

      const data = mockIntegration.update.mock.calls[0][0].data;
      expect(data.token).toBeUndefined();
      expect(data.refreshToken).toBeUndefined();
    });
  });

  describe('setBetweenRefreshSteps', () => {
    it('updates only the integration matching id and organizationId', async () => {
      await repository.setBetweenRefreshSteps('org-1', 'int-1');

      expect(mockIntegration.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'int-1', organizationId: 'org-1' },
          data: { inBetweenSteps: true },
        })
      );
    });
  });

  describe('updateNameAndUrl', () => {
    it('updates only the integration matching id and organizationId', async () => {
      await repository.updateNameAndUrl('org-1', 'int-1', 'New Name', 'https://pic.png');

      expect(mockIntegration.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'int-1', organizationId: 'org-1' },
          data: { name: 'New Name', picture: 'https://pic.png' },
        })
      );
    });
  });

  describe('getPlugForOrg', () => {
    it('returns the plug scoped to the organization', async () => {
      await repository.getPlugForOrg('org-1', 'plug-1');

      expect(mockPlugs.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'plug-1', organizationId: 'org-1' },
        })
      );
    });
  });

  describe('getPlugForSystem', () => {
    it('returns the plug without org scoping for the Inngest worker', async () => {
      await repository.getPlugForSystem('plug-1');

      expect(mockPlugs.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'plug-1' },
        })
      );
    });
  });

  describe('createOrUpdateIntegration — rootInternalId', () => {
    const connect = (rootInternalId?: string) =>
      repository.createOrUpdateIntegration(
        undefined, false, 'org-1', 'Name', undefined, 'social', 'internal-1', 'instagram-standalone',
        'tok', '', 3600, 'user', false, undefined, undefined, undefined, undefined, 'v1', rootInternalId,
      );

    beforeEach(() => {
      mockIntegration.upsert = vi.fn().mockResolvedValue({ id: 'int-1' });
    });

    it('defaults rootInternalId to internalId (providers with a single identity)', async () => {
      await connect();
      const { create, update } = mockIntegration.upsert.mock.calls[0][0];
      expect(create.rootInternalId).toBe('internal-1');
      expect(update).not.toHaveProperty('rootInternalId');
    });

    it('persists the provider-reported platform id and backfills it on reconnect', async () => {
      await connect('app-scoped-9');
      const { create, update } = mockIntegration.upsert.mock.calls[0][0];
      expect(create.internalId).toBe('internal-1');
      expect(create.rootInternalId).toBe('app-scoped-9');
      expect(update.rootInternalId).toBe('app-scoped-9');
    });
  });

  describe('createOrUpdateIntegration — Pinterest display name', () => {
    const connect = (provider: string, name: string) =>
      repository.createOrUpdateIntegration(
        undefined, false, 'org-1', name, undefined, 'social', 'internal-1', provider,
        'tok', '', 3600, 'user',
      );

    beforeEach(() => {
      mockIntegration.upsert = vi.fn().mockResolvedValue({ id: 'int-1' });
    });

    it('updates a trimmed Pinterest account name on reconnect', async () => {
      await connect('pinterest', '  Solstice Supply Co.  ');
      const { update } = mockIntegration.upsert.mock.calls[0][0];
      expect(update.name).toBe('Solstice Supply Co.');
    });

    it('does not overwrite another provider’s stored name', async () => {
      await connect('instagram-standalone', 'Provider-renamed account');
      const { update } = mockIntegration.upsert.mock.calls[0][0];
      expect(update).not.toHaveProperty('name');
    });

    it('does not replace a Pinterest name with blank input', async () => {
      await connect('pinterest', '   ');
      const { update } = mockIntegration.upsert.mock.calls[0][0];
      expect(update).not.toHaveProperty('name');
    });
  });

  describe('findByMetaUser', () => {
    it('matches live rows of the given providers by root or internal id, across orgs', async () => {
      await repository.findByMetaUser(['facebook', 'instagram'], 'fb-9');
      expect(mockIntegration.findMany).toHaveBeenCalledWith({
        where: {
          providerIdentifier: { in: ['facebook', 'instagram'] },
          deletedAt: null,
          OR: [{ rootInternalId: 'fb-9' }, { internalId: 'fb-9' }],
        },
      });
    });
  });

  describe('getPostingTimes', () => {
    it('scopes selected channels by organization and active state', async () => {
      await repository.getPostingTimes('org-1', ['int-1', 'int-2']);

      expect(mockIntegration.findMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['int-1', 'int-2'] },
          organizationId: 'org-1',
          disabled: false,
          deletedAt: null,
        },
        select: { id: true, postingTimes: true },
      });
    });

    it('keeps the unfiltered organization-wide lookup for legacy callers', async () => {
      await repository.getPostingTimes('org-1');

      expect(mockIntegration.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          disabled: false,
          deletedAt: null,
        },
        select: { id: true, postingTimes: true },
      });
    });
  });

  describe('getIntegrationsList', () => {
    it('returns channels in deterministic id order', async () => {
      await repository.getIntegrationsList('org-1');

      expect(mockIntegration.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          deletedAt: null,
        },
        orderBy: { id: 'asc' },
      });
    });
  });

  describe('disableIntegrations', () => {
    it('includes organizationId in the bulk disable update', async () => {
      mockIntegration.findMany.mockResolvedValue([{ id: 'int-1' }, { id: 'int-2' }]);

      await repository.disableIntegrations('org-1', 10);

      expect(mockIntegration.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: { in: ['int-1', 'int-2'] },
            organizationId: 'org-1',
          }),
          data: { disabled: true },
        })
      );
    });
  });

  describe('enableChannel quota admission (KAN-1111)', () => {
    it('re-counts enabled channels under the org lock and refuses the last slot', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      mockIntegration.findFirst.mockResolvedValue({ disabled: true });
      mockIntegration.count.mockResolvedValue(2);

      await expect(
        repository.enableChannel('org-1', 'int-1', 2)
      ).rejects.toBeInstanceOf(QuotaExceededException);
      expect(mockIntegration.count).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', deletedAt: null, disabled: false },
      });
      expect(mockIntegration.update).not.toHaveBeenCalled();
    });

    it('enables the channel when an enabled slot remains', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      mockIntegration.findFirst.mockResolvedValue({ disabled: true });
      mockIntegration.count.mockResolvedValue(1);

      await repository.enableChannel('org-1', 'int-1', 2);

      expect(mockIntegration.update).toHaveBeenCalledWith({
        where: { id: 'int-1', organizationId: 'org-1' },
        data: { disabled: false },
      });
    });

    it('keeps re-enabling an already enabled channel idempotent at the cap', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      mockIntegration.findFirst.mockResolvedValue({ disabled: false });

      await repository.enableChannel('org-1', 'int-1', 2);

      expect(mockIntegration.count).not.toHaveBeenCalled();
      expect(mockIntegration.update).toHaveBeenCalled();
    });

    it('skips the cap and lock when billing is disabled', async () => {
      mockIntegration.findFirst.mockResolvedValue({ disabled: true });

      await repository.enableChannel('org-1', 'int-1', 2);

      expect(mockIntegration.count).not.toHaveBeenCalled();
    });
  });

  describe('channel connect quota admission (KAN-1396)', () => {
    const connect = (internalId = 'new-channel') =>
      repository.createOrUpdateIntegration(
        undefined,
        false,
        'org-1',
        'New channel',
        undefined,
        'social',
        internalId,
        'test',
        'tok'
      );

    const subscription = (totalChannels = 2) => ({
      subscriptionTier: 'STARTER',
      totalChannels,
      extraChannels: 0,
      limitOverrides: null,
      gracePeriodEnd: null,
      deletedAt: null,
    });

    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      mockIntegration.upsert = vi.fn().mockResolvedValue({ id: 'int-1' });
    });

    it('lets a new connect take the last free channel slot under the lock', async () => {
      mockSubscription.findFirst.mockResolvedValue(subscription(2));
      mockIntegration.count
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(2);

      await connect();

      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      expect(mockIntegration.upsert).toHaveBeenCalled();
    });

    it('refuses a connect that would exceed the effective channel cap', async () => {
      mockSubscription.findFirst.mockResolvedValue(subscription(2));
      mockIntegration.count
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(3);

      await expect(connect()).rejects.toBeInstanceOf(QuotaExceededException);
      expect(mockIntegration.upsert).toHaveBeenCalled();
    });

    it('allows re-authenticating an already-counted channel at the cap', async () => {
      mockSubscription.findFirst.mockResolvedValue(subscription(2));
      mockIntegration.count.mockResolvedValue(2);

      await connect();

      expect(mockIntegration.upsert).toHaveBeenCalled();
      expect(mockSubscription.findFirst).not.toHaveBeenCalled();
    });

    it('lets a refreshNeeded channel reconnect while the org is at its cap', async () => {
      mockIntegration.findUnique.mockResolvedValue({ deletedAt: null });
      mockSubscription.findFirst.mockResolvedValue(subscription(2));
      mockIntegration.count
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(3);

      await connect('expired-channel');

      expect(mockIntegration.upsert).toHaveBeenCalled();
      expect(mockSubscription.findFirst).not.toHaveBeenCalled();
    });

    it('refuses a connect that revives a soft-deleted channel past the cap', async () => {
      mockIntegration.findUnique.mockResolvedValue({
        deletedAt: new Date(),
      });
      mockSubscription.findFirst.mockResolvedValue(subscription(2));
      mockIntegration.count
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(3);

      await expect(connect('revived-channel')).rejects.toBeInstanceOf(
        QuotaExceededException
      );
    });

    it('refuses a page save that revives a deleted channel past the cap', async () => {
      mockSubscription.findFirst.mockResolvedValue(subscription(2));
      mockIntegration.count
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(3);

      await expect(
        repository.updateIntegration('int-1', {
          organizationId: 'org-1',
          internalId: 'revived-channel',
          name: 'Revived',
        })
      ).rejects.toBeInstanceOf(QuotaExceededException);
    });

    it('allows a page save of an already-counted channel at the cap', async () => {
      mockSubscription.findFirst.mockResolvedValue(subscription(2));
      mockIntegration.count.mockResolvedValue(2);

      await repository.updateIntegration('int-1', {
        organizationId: 'org-1',
        internalId: 'existing-channel',
        name: 'Updated',
      });

      expect(mockIntegration.update).toHaveBeenCalled();
      expect(mockSubscription.findFirst).not.toHaveBeenCalled();
    });

    it('skips the channel lock and count when billing is disabled', async () => {
      delete process.env.STRIPE_PUBLISHABLE_KEY;

      await connect();

      expect(mockQueryRaw).not.toHaveBeenCalled();
      expect(mockIntegration.count).not.toHaveBeenCalled();
      expect(mockIntegration.upsert).toHaveBeenCalled();
    });
  });
});
