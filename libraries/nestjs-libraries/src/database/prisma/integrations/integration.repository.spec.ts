import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: vi.fn(function () {
    return { model: {} };
  }),
  PrismaTransaction: vi.fn(function () {
    return { model: {} };
  }),
}));

import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { IntegrationRepository } from './integration.repository';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';

describe('IntegrationRepository', () => {
  let repository: IntegrationRepository;
  let mockIntegration: Record<string, ReturnType<typeof vi.fn>>;
  let mockPosts: Record<string, ReturnType<typeof vi.fn>>;
  let mockSocialComments: Record<string, ReturnType<typeof vi.fn>>;
  let mockPostAnalyticsSnapshots: Record<string, ReturnType<typeof vi.fn>>;
  let mockPlugs: Record<string, ReturnType<typeof vi.fn>>;
  let mockAlertRules: Record<string, ReturnType<typeof vi.fn>>;
  let transactionRepo: { model: Record<string, ReturnType<typeof vi.fn>> };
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

    mockSocialComments = {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    };

    mockPostAnalyticsSnapshots = {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    };

    mockSubscription = {
      findFirst: vi.fn().mockResolvedValue(null),
    };

    mockPlugs = {
      findFirst: vi.fn().mockResolvedValue(null),
    };

    mockAlertRules = {
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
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
      socialComment: mockSocialComments,
      postAnalyticsSnapshot: mockPostAnalyticsSnapshots,
      subscription: mockSubscription,
      analyticsAlertRule: mockAlertRules,
      $queryRaw: mockQueryRaw,
    };
    transactionRepo = new (PrismaTransaction as any)();
    transactionRepo.model = {
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) =>
        work(tx)
      ),
    };

    repository = new IntegrationRepository(
      integrationRepo,
      postsRepo,
      plugsRepo,
      mentionsRepo,
      transactionRepo as any
    );
  });

  afterEach(() => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
  });

  describe('updateIntegration', () => {
    it('moves the previous channel posts to the replacement instead of soft-deleting them', async () => {
      mockIntegration.findUnique.mockResolvedValue({ id: 'existing-id' });

      await repository.updateIntegration('int-1', {
        organizationId: 'org-1',
        internalId: 'internal-1',
      });

      expect(mockPosts.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            integrationId: 'existing-id',
            organizationId: 'org-1',
            deletedAt: null,
          }),
          data: { integrationId: 'int-1' },
        })
      );
    });

    it('moves the previous channel post comments and analytics snapshots with the posts', async () => {
      mockIntegration.findUnique.mockResolvedValue({ id: 'existing-id' });

      await repository.updateIntegration('int-1', {
        organizationId: 'org-1',
        internalId: 'internal-1',
      });

      const movedPosts = {
        integrationId: 'existing-id',
        organizationId: 'org-1',
        deletedAt: null,
      };

      expect(mockSocialComments.updateMany).toHaveBeenCalledWith({
        where: { integrationId: 'existing-id', post: movedPosts },
        data: { integrationId: 'int-1' },
      });
      expect(mockPostAnalyticsSnapshots.updateMany).toHaveBeenCalledWith({
        where: { integrationId: 'existing-id', post: movedPosts },
        data: { integrationId: 'int-1' },
      });

      // Per-post rows must move before the posts themselves, while their
      // post.integrationId still points at the retired channel.
      expect(mockSocialComments.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        mockPosts.updateMany.mock.invocationCallOrder[0]
      );
      expect(
        mockPostAnalyticsSnapshots.updateMany.mock.invocationCallOrder[0]
      ).toBeLessThan(mockPosts.updateMany.mock.invocationCallOrder[0]);
    });

    it('treats re-selecting the same page as a refresh: keeps posts and the channel live', async () => {
      mockIntegration.findUnique.mockResolvedValue({ id: 'int-1' });

      await repository.updateIntegration('int-1', {
        organizationId: 'org-1',
        internalId: 'internal-1',
        name: 'Refreshed',
      });

      expect(mockPosts.updateMany).not.toHaveBeenCalled();
      expect(mockSocialComments.updateMany).not.toHaveBeenCalled();
      expect(mockPostAnalyticsSnapshots.updateMany).not.toHaveBeenCalled();
      expect(mockAlertRules.deleteMany).not.toHaveBeenCalled();
      expect(mockIntegration.update).toHaveBeenCalledTimes(1);
      expect(mockIntegration.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'int-1', organizationId: 'org-1' },
          data: expect.objectContaining({
            name: 'Refreshed',
            deletedAt: null,
            disabled: false,
          }),
        })
      );
      expect(mockIntegration.update.mock.calls[0][0].data.internalId).toBe(
        'internal-1'
      );
    });

    it('does not touch posts for a cross-org integration lookup', async () => {
      mockIntegration.findUnique.mockResolvedValue(null);

      await repository.updateIntegration('int-1', {
        organizationId: 'org-2',
        internalId: 'internal-1',
      });

      expect(mockPosts.updateMany).not.toHaveBeenCalled();
      expect(mockSocialComments.updateMany).not.toHaveBeenCalled();
      expect(mockPostAnalyticsSnapshots.updateMany).not.toHaveBeenCalled();
      expect(mockAlertRules.deleteMany).not.toHaveBeenCalled();
    });

    it('runs the duplicate lookup and every write in one transaction', async () => {
      mockIntegration.findUnique.mockResolvedValue({ id: 'existing-id' });

      await repository.updateIntegration('int-1', {
        organizationId: 'org-1',
        internalId: 'internal-1',
        name: 'Revived',
      });

      expect(transactionRepo.model.$transaction).toHaveBeenCalledTimes(1);
      // Within the callback: findExisting → per-post move → post reassignment → duplicate update → revival.
      expect(mockIntegration.findUnique).toHaveBeenCalledTimes(1);
      expect(mockSocialComments.updateMany).toHaveBeenCalledTimes(1);
      expect(mockPostAnalyticsSnapshots.updateMany).toHaveBeenCalledTimes(1);
      expect(mockPosts.updateMany).toHaveBeenCalledTimes(1);
      expect(mockIntegration.update).toHaveBeenCalledTimes(2);
    });

    it('propagates a failed replacement update after the destructive writes so the transaction rolls back', async () => {
      mockIntegration.findUnique.mockResolvedValue({ id: 'existing-id' });
      mockIntegration.update
        .mockResolvedValueOnce({ id: 'existing-id' })
        .mockRejectedValueOnce(new Error('replacement update failed'));

      await expect(
        repository.updateIntegration('int-1', {
          organizationId: 'org-1',
          internalId: 'internal-1',
          name: 'Revived',
        })
      ).rejects.toThrow('replacement update failed');

      expect(mockPosts.updateMany).toHaveBeenCalledTimes(1);
      expect(mockIntegration.update).toHaveBeenCalledTimes(2);
    });

    it('scopes both the duplicate retirement and the revival update by organizationId', async () => {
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
      // The retired duplicate takes its channel-scoped alert rules with it.
      expect(mockAlertRules.deleteMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', integrationId: 'existing-id' },
      });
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

  describe('updateIntegrationPicture', () => {
    it('updates only the picture for the integration matching id and organizationId', async () => {
      await repository.updateIntegrationPicture(
        'org-1',
        'int-1',
        'https://app.example.com/uploads/org-1/pic.png'
      );

      expect(mockIntegration.update).toHaveBeenCalledWith({
        where: { id: 'int-1', organizationId: 'org-1' },
        data: { picture: 'https://app.example.com/uploads/org-1/pic.png' },
      });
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

    it('returns the included integration with decrypted tokens', async () => {
      const encryptedToken = AuthService.fixedEncryption('decrypted-access-token');
      const encryptedRefreshToken = AuthService.fixedEncryption('decrypted-refresh-token');
      mockPlugs.findFirst.mockResolvedValue({
        id: 'plug-1',
        integration: {
          id: 'int-1',
          token: encryptedToken,
          refreshToken: encryptedRefreshToken,
        },
      });

      const plug = await repository.getPlugForSystem('plug-1');

      expect(encryptedToken).toMatch(/^v2:/);
      expect(encryptedRefreshToken).toMatch(/^v2:/);
      expect(plug?.integration).toEqual({
        id: 'int-1',
        token: 'decrypted-access-token',
        refreshToken: 'decrypted-refresh-token',
      });
    });
  });

  describe('getProviderVersion', () => {
    it("returns the row's pinned version", async () => {
      mockIntegration.findUnique.mockResolvedValue({
        providerVersion: 'v2',
        deletedAt: null,
      });

      await expect(
        repository.getProviderVersion('org-1', 'internal-1')
      ).resolves.toBe('v2');
      expect(mockIntegration.findUnique).toHaveBeenCalledWith({
        where: {
          organizationId_internalId: {
            organizationId: 'org-1',
            internalId: 'internal-1',
          },
        },
        select: { providerVersion: true, deletedAt: true },
      });
    });

    it('returns undefined when the channel does not exist', async () => {
      mockIntegration.findUnique.mockResolvedValue(null);

      await expect(
        repository.getProviderVersion('org-1', 'missing')
      ).resolves.toBeUndefined();
    });

    it('returns undefined for a soft-deleted channel (a reconnect is a new connect)', async () => {
      mockIntegration.findUnique.mockResolvedValue({
        providerVersion: 'v2',
        deletedAt: new Date(),
      });

      await expect(
        repository.getProviderVersion('org-1', 'deleted')
      ).resolves.toBeUndefined();
    });
  });

  describe('deleteChannel', () => {
    it('deletes the channel-scoped alert rules and soft-deletes the channel atomically', async () => {
      await repository.deleteChannel('org-1', 'int-1');

      expect(mockAlertRules.deleteMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', integrationId: 'int-1' },
      });
      expect(mockIntegration.update).toHaveBeenCalledWith({
        where: { id: 'int-1', organizationId: 'org-1' },
        data: { deletedAt: expect.any(Date) },
      });
      expect(transactionRepo.model.$transaction).toHaveBeenCalledTimes(1);
    });

    it('rolls the rule delete back when the channel update fails', async () => {
      mockIntegration.update.mockRejectedValue(new Error('Channel not found'));

      await expect(repository.deleteChannel('org-1', 'missing')).rejects.toThrow(
        'Channel not found'
      );
      // The transaction callback owns both writes, so the delete is never
      // committed without the soft-delete.
      expect(mockAlertRules.deleteMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', integrationId: 'missing' },
      });
      expect(transactionRepo.model.$transaction).toHaveBeenCalledTimes(1);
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

    it('clears the comment-sync pause on a user-initiated reconnect but not on a token refresh', async () => {
      await connect();
      expect(mockIntegration.upsert.mock.calls[0][0].update.commentsRefreshNeeded).toBe(false);

      await repository.createOrUpdateIntegration(
        undefined, false, 'org-1', 'Name', undefined, 'social', 'internal-1', 'slack',
        'tok', '', 3600,
      );
      expect(mockIntegration.upsert.mock.calls[1][0].update).not.toHaveProperty(
        'commentsRefreshNeeded'
      );
    });
  });

  describe('createOrUpdateIntegration — oneTimeToken propagation', () => {
    it('limits shared-token propagation to the same organization and provider', async () => {
      mockIntegration.upsert = vi.fn().mockResolvedValue({ id: 'int-1' });
      mockIntegration.findFirst.mockResolvedValue({
        rootInternalId: 'linkedin-person',
      });

      await repository.createOrUpdateIntegration(
        undefined,
        true,
        'org-1',
        'LinkedIn',
        undefined,
        'social',
        'linkedin-person',
        'linkedin',
        'new-access-token',
        'new-refresh-token',
        3600,
        'user'
      );

      expect(mockIntegration.updateMany).toHaveBeenCalledWith({
        where: {
          id: { not: 'int-1' },
          organizationId: 'org-1',
          providerIdentifier: 'linkedin',
          rootInternalId: 'linkedin-person',
        },
        data: {
          token: expect.stringMatching(/^v2:/),
          refreshToken: expect.stringMatching(/^v2:/),
          refreshNeeded: false,
          tokenExpiration: expect.any(Date),
        },
      });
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

  describe('createOrUpdateIntegration — provider version pin', () => {
    const connect = (providerVersion?: string) =>
      repository.createOrUpdateIntegration(
        undefined,
        false,
        'org-1',
        'Name',
        undefined,
        'social',
        'internal-1',
        'skool',
        'tok',
        '',
        3600,
        'user',
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        providerVersion
      );

    beforeEach(() => {
      mockIntegration.upsert = vi.fn().mockResolvedValue({ id: 'int-1' });
    });

    it('creates a new row on the requested version and defaults to v1', async () => {
      await connect();
      let { create } = mockIntegration.upsert.mock.calls[0][0];
      expect(create.providerVersion).toBe('v1');

      mockIntegration.upsert.mockClear();
      await connect('v2');
      ({ create } = mockIntegration.upsert.mock.calls[0][0]);
      expect(create.providerVersion).toBe('v2');
    });

    it('does not reset the stored version when a refresh omits it', async () => {
      await connect();
      const { update } = mockIntegration.upsert.mock.calls[0][0];
      // A refresh/re-auth caller passes no version: the update must leave the
      // row's pin untouched (AGENTS.md: rows keep their version until an
      // explicit upgrade) instead of writing the v1 default.
      expect(update).not.toHaveProperty('providerVersion');
    });

    it('writes an explicitly supplied version so a connect can pin v2', async () => {
      await connect('v2');
      const { update } = mockIntegration.upsert.mock.calls[0][0];
      expect(update.providerVersion).toBe('v2');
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

    it('can include soft-deleted rows for legal data deletion', async () => {
      await repository.findByMetaUser(['threads'], 'th-9', { includeDeleted: true });
      expect(mockIntegration.findMany).toHaveBeenCalledWith({
        where: {
          providerIdentifier: { in: ['threads'] },
          OR: [{ rootInternalId: 'th-9' }, { internalId: 'th-9' }],
        },
      });
    });

    it('scopes tenant-owned app callbacks to the verified org and bound provider config', async () => {
      await repository.findByMetaUser(['facebook', 'instagram'], 'fb-9', {
        organizationId: 'org-1',
        providerConfigId: 'cfg-1',
      });
      expect(mockIntegration.findMany).toHaveBeenCalledWith({
        where: {
          providerIdentifier: { in: ['facebook', 'instagram'] },
          deletedAt: null,
          organizationId: 'org-1',
          providerConfigId: 'cfg-1',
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

  describe('hasActiveIntegration', () => {
    it('scopes the probe to the organization and usable channel state', async () => {
      mockIntegration.findFirst.mockResolvedValue({ id: 'int-1' });

      await expect(repository.hasActiveIntegration('org-1')).resolves.toBe(true);

      expect(mockIntegration.findFirst).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          deletedAt: null,
          disabled: false,
          refreshNeeded: false,
          inBetweenSteps: false,
        },
        select: { id: true },
      });
    });

    it('returns false when no channel matches', async () => {
      mockIntegration.findFirst.mockResolvedValue(null);

      await expect(repository.hasActiveIntegration('org-1')).resolves.toBe(false);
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

    const refresh = (
      internalId = 'existing-channel',
      integrationId = 'int-existing'
    ) =>
      repository.createOrUpdateIntegration(
        undefined,
        false,
        'org-1',
        'New channel',
        undefined,
        'social',
        internalId,
        'test',
        'tok',
        'rotated-refresh',
        3600,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        integrationId
      );

    const subscription = (totalChannels = 2) => ({
      subscriptionTier: 'STARTER',
      totalChannels,
      extraChannels: 0,
      limitOverrides: null,
      gracePeriodEnd: null,
      deletedAt: null,
    });

    const recordNotFound = () =>
      Object.assign(new Error('Record to update not found'), {
        code: 'P2025',
      });

    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      mockIntegration.upsert = vi.fn().mockResolvedValue({ id: 'int-1' });
      // By default the conditional live-row fast path finds no live row, so
      // synchronous tests exercise the locked admission/upsert path.
      mockIntegration.update.mockRejectedValue(recordNotFound());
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

    it('gives the write transaction explicit maxWait/timeout budgets', async () => {
      mockSubscription.findFirst.mockResolvedValue(subscription(2));
      mockIntegration.count
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(2);

      await connect();

      expect(transactionRepo.model.$transaction).toHaveBeenLastCalledWith(
        expect.any(Function),
        { timeout: 30000, maxWait: 10000 }
      );
    });

    it('conditionally updates a live counted channel without taking the lock or counting', async () => {
      mockIntegration.update.mockResolvedValue({ id: 'int-existing' });

      await expect(connect('existing-channel')).resolves.toEqual({
        id: 'int-existing',
      });

      expect(mockIntegration.update).toHaveBeenCalledTimes(1);
      const updateArgs = mockIntegration.update.mock.calls[0][0];
      expect(updateArgs.where).toEqual({
        organizationId_internalId: {
          organizationId: 'org-1',
          internalId: 'existing-channel',
        },
        deletedAt: null,
        refreshNeeded: false,
      });
      // The fast path must not revive a deleted row or repoint/uncount it.
      expect(updateArgs.data).not.toHaveProperty('deletedAt');
      expect(updateArgs.data).not.toHaveProperty('internalId');
      expect(updateArgs.data).not.toHaveProperty('organizationId');
      expect(updateArgs.data).not.toHaveProperty('refreshNeeded');
      expect(mockQueryRaw).not.toHaveBeenCalled();
      expect(mockIntegration.count).not.toHaveBeenCalled();
      expect(mockSubscription.findFirst).not.toHaveBeenCalled();
      expect(mockIntegration.upsert).not.toHaveBeenCalled();
    });

    it('falls back to locked admission and re-reads when the live-row update misses', async () => {
      mockIntegration.findUnique.mockResolvedValue({
        deletedAt: new Date(),
        refreshNeeded: false,
      });
      mockSubscription.findFirst.mockResolvedValue(subscription(2));
      mockIntegration.count
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(2);

      await expect(connect('revived-channel')).resolves.toEqual({ id: 'int-1' });

      expect(mockIntegration.update).toHaveBeenCalledTimes(1);
      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      expect(mockIntegration.findUnique).toHaveBeenCalledWith({
        where: {
          organizationId_internalId: {
            organizationId: 'org-1',
            internalId: 'revived-channel',
          },
        },
        select: { deletedAt: true },
      });
      expect(mockQueryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        mockIntegration.findUnique.mock.invocationCallOrder[0]
      );
      expect(mockIntegration.upsert).toHaveBeenCalled();
    });

    it('refresh-only: conditionally updates the live target by id without the lock or count', async () => {
      mockIntegration.update.mockResolvedValue({ id: 'int-existing' });

      await expect(refresh()).resolves.toEqual({ id: 'int-existing' });

      expect(mockIntegration.update).toHaveBeenCalledTimes(1);
      const updateArgs = mockIntegration.update.mock.calls[0][0];
      expect(updateArgs.where).toEqual({
        organizationId_internalId: {
          organizationId: 'org-1',
          internalId: 'existing-channel',
        },
        id: 'int-existing',
        deletedAt: null,
        refreshNeeded: false,
      });
      expect(updateArgs.data).not.toHaveProperty('deletedAt');
      expect(updateArgs.data).not.toHaveProperty('internalId');
      expect(updateArgs.data).not.toHaveProperty('organizationId');
      expect(updateArgs.data).not.toHaveProperty('refreshNeeded');
      expect(mockQueryRaw).not.toHaveBeenCalled();
      expect(mockIntegration.count).not.toHaveBeenCalled();
      expect(mockSubscription.findFirst).not.toHaveBeenCalled();
      expect(mockIntegration.upsert).not.toHaveBeenCalled();
    });

    it('refresh-only: treats a missed live-row update as a no-op without locked admission', async () => {
      mockSubscription.findFirst.mockResolvedValue(subscription(2));

      await expect(refresh()).resolves.toBeNull();

      expect(mockIntegration.update).toHaveBeenCalledTimes(1);
      expect(mockQueryRaw).not.toHaveBeenCalled();
      expect(mockIntegration.count).not.toHaveBeenCalled();
      expect(mockIntegration.findUnique).not.toHaveBeenCalled();
      expect(mockIntegration.upsert).not.toHaveBeenCalled();
    });

    it('refresh-only: does not revive or recreate a deleted row when billing is disabled', async () => {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      mockIntegration.update.mockRejectedValue(recordNotFound());

      await expect(refresh()).resolves.toBeNull();

      expect(mockIntegration.update).toHaveBeenCalledTimes(1);
      expect(mockIntegration.upsert).not.toHaveBeenCalled();
      expect(mockQueryRaw).not.toHaveBeenCalled();
    });

    it('refresh-only: propagates unexpected errors from the conditional update', async () => {
      mockIntegration.update.mockRejectedValueOnce(new Error('write failed'));

      await expect(refresh()).rejects.toThrow('write failed');

      expect(mockIntegration.upsert).not.toHaveBeenCalled();
      expect(mockQueryRaw).not.toHaveBeenCalled();
    });

    it('propagates unexpected errors from the conditional live-row update', async () => {
      mockIntegration.update.mockRejectedValueOnce(new Error('write failed'));

      await expect(connect('existing-channel')).rejects.toThrow('write failed');

      expect(mockIntegration.upsert).not.toHaveBeenCalled();
      expect(mockQueryRaw).not.toHaveBeenCalled();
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
      mockIntegration.findUnique.mockResolvedValue({
        deletedAt: null,
        refreshNeeded: true,
      });
      mockSubscription.findFirst.mockResolvedValue(subscription(2));
      mockIntegration.count
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(3);

      await connect('expired-channel');

      // A refreshNeeded row is not already counted, so it takes the locked
      // admission path (the unlocked fast path refuses refreshNeeded rows).
      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      expect(mockIntegration.upsert).toHaveBeenCalled();
      expect(mockSubscription.findFirst).not.toHaveBeenCalled();
    });

    it('stores fresh extension cookies and clears refreshNeeded when re-authorizing a flagged channel', async () => {
      mockIntegration.findUnique.mockResolvedValue({
        deletedAt: null,
        refreshNeeded: true,
      });
      mockSubscription.findFirst.mockResolvedValue(subscription(2));
      mockIntegration.count
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(2);
      mockIntegration.upsert.mockResolvedValue({ id: 'int-expired' });

      await expect(
        repository.createOrUpdateIntegration(
          undefined,
          false,
          'org-1',
          'Skool',
          undefined,
          'social',
          'expired-channel',
          'skool',
          'fresh-access-token',
          '',
          3600,
          undefined,
          false,
          undefined,
          undefined,
          'enc:fresh-cookies',
          undefined,
          undefined,
          undefined,
          undefined
        )
      ).resolves.toEqual({ id: 'int-expired' });

      // No refresh-only id: a refreshNeeded row must go through the locked
      // admission upsert that clears the flag rather than no-oping on a miss.
      expect(mockIntegration.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId_internalId: {
              organizationId: 'org-1',
              internalId: 'expired-channel',
            },
            deletedAt: null,
            refreshNeeded: false,
          },
        })
      );
      const upsertArgs = mockIntegration.upsert.mock.calls[0][0];
      expect(upsertArgs.update.refreshNeeded).toBe(false);
      expect(upsertArgs.update.customInstanceDetails).toBe(
        'enc:fresh-cookies'
      );
      expect(upsertArgs.update.token).toMatch(/^v2:/);
      expect(upsertArgs.update.token).not.toBe('fresh-access-token');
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
      mockIntegration.update.mockResolvedValue({ id: 'int-1' });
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
      mockIntegration.update.mockResolvedValue({ id: 'int-1' });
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
