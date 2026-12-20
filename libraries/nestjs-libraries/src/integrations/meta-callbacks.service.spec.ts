import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';

const redisStore = new Map<string, string>();
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => void redisStore.set(key, value)),
  },
}));

import { MetaCallbacksService, metaDeletionStatusKey } from './meta-callbacks.service';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';

const b64url = (input: Buffer | string) =>
  Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Build a Meta signed_request exactly as Meta does. */
const sign = (secret: string, payload: Record<string, unknown>) => {
  const payloadB64 = b64url(JSON.stringify(payload));
  const sig = createHmac('sha256', secret).update(payloadB64).digest();
  return `${b64url(sig)}.${payloadB64}`;
};

const integration = (over: Record<string, unknown>) => ({
  id: 'int-1',
  organizationId: 'org-1',
  name: 'Page',
  providerIdentifier: 'facebook',
  internalId: 'page-1',
  rootInternalId: 'fbuser-1',
  ...over,
});

describe('MetaCallbacksService', () => {
  let service: MetaCallbacksService;
  let prisma: any;
  let integrationRepository: any;
  let integrationService: any;
  let integrationManager: any;
  let postsService: any;
  let usersRepository: any;
  let authProviderRepository: any;
  let encryption: any;
  let auditService: any;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    redisStore.clear();
    process.env.FACEBOOK_APP_SECRET = 'fb-secret';
    process.env.INSTAGRAM_APP_SECRET = 'ig-secret';
    process.env.THREADS_APP_SECRET = 'th-secret';
    process.env.FRONTEND_URL = 'https://app.example/';
    prisma = {
      $transaction: vi.fn(async (ops: unknown[]) => ops),
      plugs: { deleteMany: vi.fn((a) => ({ op: 'plugs', ...a })) },
      socialComment: { deleteMany: vi.fn((a) => ({ op: 'socialComment', ...a })) },
      postAnalyticsSnapshot: { deleteMany: vi.fn((a) => ({ op: 'postAnalyticsSnapshot', ...a })) },
      analyticsSnapshot: { deleteMany: vi.fn((a) => ({ op: 'analyticsSnapshot', ...a })) },
      analyticsAnomaly: { deleteMany: vi.fn((a) => ({ op: 'analyticsAnomaly', ...a })) },
      analyticsAlertRule: { deleteMany: vi.fn((a) => ({ op: 'analyticsAlertRule', ...a })) },
      integration: { update: vi.fn((a) => ({ op: 'integration', ...a })) },
      orgProviderConfiguration: { findMany: vi.fn().mockResolvedValue([]) },
    };
    integrationRepository = { findByMetaUser: vi.fn().mockResolvedValue([]) };
    integrationService = {
      disconnectChannel: vi.fn().mockResolvedValue(undefined),
      getPostsForChannel: vi.fn().mockResolvedValue([]),
    };
    integrationManager = { invalidateIntegrationListCache: vi.fn().mockResolvedValue(undefined) };
    postsService = {
      deletePost: vi.fn().mockResolvedValue({ error: false }),
      deletePostForDataDeletion: vi.fn().mockResolvedValue({ error: false }),
    };
    usersRepository = { getUserByProvider: vi.fn().mockResolvedValue(null) };
    authProviderRepository = { findByProvider: vi.fn().mockResolvedValue(null) };
    encryption = { decrypt: vi.fn((v: string) => v.replace(/^enc:/, '')) };
    auditService = { create: vi.fn().mockResolvedValue(undefined) };
    service = new MetaCallbacksService(
      prisma,
      integrationRepository,
      integrationService,
      integrationManager,
      postsService,
      usersRepository,
      authProviderRepository,
      encryption,
      auditService,
    );
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  describe('parseSignedRequest', () => {
    it.each([
      ['fb-secret', 'facebook', 'FACEBOOK_APP_SECRET'],
      ['ig-secret', 'instagram-standalone', 'INSTAGRAM_APP_SECRET'],
      ['th-secret', 'threads', 'THREADS_APP_SECRET'],
    ])('verifies a request signed with %s and resolves the app family', async (secret, family, source) => {
      const parsed = await service.parseSignedRequest(
        sign(secret, { user_id: 12345, algorithm: 'HMAC-SHA256', issued_at: 1700000000 }),
      );
      expect(parsed).toMatchObject({ family, source, payload: { user_id: '12345', issued_at: 1700000000 } });
    });

    it('accepts the Facebook SSO secret from AuthProviderConfig when enabled', async () => {
      authProviderRepository.findByProvider.mockResolvedValue({ enabled: true, clientSecret: 'enc:sso-secret' });
      const parsed = await service.parseSignedRequest(sign('sso-secret', { user_id: '1', algorithm: 'HMAC-SHA256' }));
      expect(parsed).toMatchObject({ family: 'facebook', source: 'AuthProviderConfig(FACEBOOK)' });
    });

    it.each([
      ['facebook', 'facebook', 'org-fb-secret'],
      ['instagram', 'facebook', 'org-ig-business-secret'],
      ['instagram-standalone', 'instagram-standalone', 'org-ig-secret'],
      ['threads', 'threads', 'org-threads-secret'],
    ])('accepts an organization %s app secret and preserves its family and scope', async (identifier, family, secret) => {
      prisma.orgProviderConfiguration.findMany.mockResolvedValue([
        {
          id: `cfg-${identifier}`,
          organizationId: `org-${identifier}`,
          identifier,
          clientSecret: `enc:${secret}`,
        },
      ]);
      const parsed = await service.parseSignedRequest(
        sign(secret, { user_id: '42', algorithm: 'HMAC-SHA256' }),
      );
      expect(parsed).toMatchObject({
        family,
        source: `OrgProviderConfiguration(${identifier})`,
        payload: { user_id: '42' },
        scopes: [{
          organizationId: `org-${identifier}`,
          providerConfigId: `cfg-${identifier}`,
          family,
        }],
      });
      expect(prisma.orgProviderConfiguration.findMany).toHaveBeenCalledWith({
        where: {
          identifier: {
            in: expect.arrayContaining(['facebook', 'instagram', 'instagram-standalone', 'threads']),
          },
        },
        select: {
          id: true,
          organizationId: true,
          identifier: true,
          clientSecret: true,
        },
      });
    });

    it('verifies a disabled organization config', async () => {
      prisma.orgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-fb', organizationId: 'org-1', identifier: 'facebook', clientSecret: 'enc:shared-secret', enabled: false },
      ]);
      const parsed = await service.parseSignedRequest(
        sign('shared-secret', { user_id: '7', algorithm: 'HMAC-SHA256' }),
      );
      expect(parsed).toMatchObject({
        family: 'facebook',
        source: 'OrgProviderConfiguration(facebook)',
        scopes: [{ organizationId: 'org-1', providerConfigId: 'cfg-fb', family: 'facebook' }],
      });
    });

    it('collects every matching organization/config scope when configs share a secret', async () => {
      prisma.orgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-a', organizationId: 'org-a', identifier: 'facebook', clientSecret: 'enc:shared-secret' },
        { id: 'cfg-b', organizationId: 'org-b', identifier: 'facebook', clientSecret: 'enc:shared-secret' },
        { id: 'cfg-c', organizationId: 'org-c', identifier: 'threads', clientSecret: 'enc:other-secret' },
      ]);
      const parsed = await service.parseSignedRequest(
        sign('shared-secret', { user_id: '7', algorithm: 'HMAC-SHA256' }),
      );
      expect(parsed?.scopes).toEqual([
        { organizationId: 'org-a', providerConfigId: 'cfg-a', family: 'facebook' },
        { organizationId: 'org-b', providerConfigId: 'cfg-b', family: 'facebook' },
      ]);
    });

    it('skips empty or undecryptable org secrets without dropping other candidates', async () => {
      prisma.orgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-null', organizationId: 'org-1', identifier: 'facebook', clientSecret: null },
        { id: 'cfg-broken', organizationId: 'org-1', identifier: 'threads', clientSecret: 'enc:broken' },
        { id: 'cfg-working', organizationId: 'org-1', identifier: 'instagram-standalone', clientSecret: 'enc:working-secret' },
      ]);
      encryption.decrypt.mockImplementation((value: string) => {
        if (value === 'enc:broken') throw new Error('bad ciphertext');
        return value.replace(/^enc:/, '');
      });

      const parsed = await service.parseSignedRequest(
        sign('working-secret', { user_id: '9', algorithm: 'HMAC-SHA256' }),
      );

      expect(parsed).toMatchObject({
        family: 'instagram-standalone',
        source: 'OrgProviderConfiguration(instagram-standalone)',
        scopes: [{ organizationId: 'org-1', providerConfigId: 'cfg-working', family: 'instagram-standalone' }],
      });
    });

    it('still verifies env secrets when the org provider config lookup fails', async () => {
      prisma.orgProviderConfiguration.findMany.mockRejectedValue(new Error('db down'));
      const parsed = await service.parseSignedRequest(
        sign('fb-secret', { user_id: '1', algorithm: 'HMAC-SHA256' }),
      );
      expect(parsed).toMatchObject({ family: 'facebook', source: 'FACEBOOK_APP_SECRET' });
    });

    it.each([
      ['tampered signature', sign('fb-secret', { user_id: '1', algorithm: 'HMAC-SHA256' }).replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))],
      ['unknown secret', sign('someone-elses-app', { user_id: '1', algorithm: 'HMAC-SHA256' })],
      ['wrong algorithm', sign('fb-secret', { user_id: '1', algorithm: 'HMAC-SHA1' })],
      ['no user_id', sign('fb-secret', { algorithm: 'HMAC-SHA256' })],
      ['malformed', 'not-a-signed-request'],
      ['non-json payload', `${b64url('sig')}.${b64url('nope')}`],
    ])('rejects %s', async (_label, value) => {
      expect(await service.parseSignedRequest(value)).toBeNull();
    });

    it('rejects non-string input', async () => {
      expect(await service.parseSignedRequest(undefined)).toBeNull();
      expect(await service.parseSignedRequest({ signed_request: 'x' })).toBeNull();
    });

    it('ignores unset secrets', async () => {
      delete process.env.FACEBOOK_APP_SECRET;
      expect(await service.parseSignedRequest(sign('fb-secret', { user_id: '1', algorithm: 'HMAC-SHA256' }))).toBeNull();
    });
  });

  describe('deauthorize', () => {
    it('marks every matching channel reconnect-needed across orgs, audits, invalidates caches', async () => {
      integrationRepository.findByMetaUser.mockResolvedValue([
        integration({ id: 'int-1', organizationId: 'org-1' }),
        integration({ id: 'int-2', organizationId: 'org-2', providerIdentifier: 'instagram' }),
      ]);
      const result = await service.deauthorize('facebook', 'fbuser-1');
      expect(result).toEqual({ channels: 2 });
      expect(integrationRepository.findByMetaUser).toHaveBeenCalledWith(['facebook', 'instagram'], 'fbuser-1');
      expect(integrationService.disconnectChannel).toHaveBeenCalledTimes(2);
      expect(integrationService.disconnectChannel).toHaveBeenCalledWith('org-2', expect.objectContaining({ id: 'int-2' }));
      expect(integrationManager.invalidateIntegrationListCache.mock.calls.map((c: any[]) => c[0]).sort()).toEqual(['org-1', 'org-2']);
      expect(auditService.create).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: 'org-1', action: 'integration.deauthorized-by-provider', entityId: 'int-1' }),
      );
      expect(postsService.deletePost).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('scopes the lookup to the app family', async () => {
      await service.deauthorize('threads', 'th-1');
      expect(integrationRepository.findByMetaUser).toHaveBeenCalledWith(['threads'], 'th-1');
      await service.deauthorize('instagram-standalone', 'ig-1');
      expect(integrationRepository.findByMetaUser).toHaveBeenCalledWith(['instagram-standalone'], 'ig-1');
    });

    it('is a no-op (0 channels) for an unknown user', async () => {
      expect(await service.deauthorize('facebook', 'nobody')).toEqual({ channels: 0 });
      expect(integrationService.disconnectChannel).not.toHaveBeenCalled();
    });

    it('disconnects every channel sharing an organization Meta app config within its org/config scope', async () => {
      prisma.orgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-shared', organizationId: 'org-1', identifier: 'facebook', clientSecret: 'enc:shared-secret' },
      ]);
      const parsed = await service.parseSignedRequest(
        sign('shared-secret', { user_id: 'fbuser-1', algorithm: 'HMAC-SHA256' }),
      );
      expect(parsed).not.toBeNull();
      integrationRepository.findByMetaUser.mockResolvedValue([
        integration({ id: 'int-1', providerConfigId: 'cfg-shared' }),
        integration({ id: 'int-2', providerIdentifier: 'instagram', providerConfigId: 'cfg-shared' }),
      ]);

      const result = await service.deauthorize(parsed!.family, parsed!.payload.user_id, parsed!.scopes);

      expect(result).toEqual({ channels: 2 });
      expect(integrationRepository.findByMetaUser).toHaveBeenCalledWith(
        ['facebook', 'instagram'],
        'fbuser-1',
        { organizationId: 'org-1', providerConfigId: 'cfg-shared' },
      );
      expect(integrationService.disconnectChannel).toHaveBeenCalledTimes(2);
      expect(integrationService.disconnectChannel).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({ id: 'int-1' }),
      );
      expect(integrationService.disconnectChannel).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({ id: 'int-2' }),
      );
    });

    it('does not let org A secret disconnect org B channel bound to a different config', async () => {
      prisma.orgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-a', organizationId: 'org-a', identifier: 'facebook', clientSecret: 'enc:org-a-secret' },
      ]);
      const orgBChannel = integration({
        id: 'int-b',
        organizationId: 'org-b',
        providerConfigId: 'cfg-b',
      });
      integrationRepository.findByMetaUser.mockImplementation(
        async (_ids: string[], _uid: string, options: { organizationId?: string; providerConfigId?: string } = {}) =>
          [orgBChannel].filter(
            (row) =>
              (!options.organizationId ||
                (row.organizationId === options.organizationId &&
                  row.providerConfigId === options.providerConfigId)),
          ),
      );
      const parsed = await service.parseSignedRequest(
        sign('org-a-secret', { user_id: 'fbuser-1', algorithm: 'HMAC-SHA256' }),
      );
      expect(parsed?.scopes).toEqual([
        { organizationId: 'org-a', providerConfigId: 'cfg-a', family: 'facebook' },
      ]);

      const result = await service.deauthorize(parsed!.family, parsed!.payload.user_id, parsed!.scopes);

      expect(result).toEqual({ channels: 0 });
      expect(integrationService.disconnectChannel).not.toHaveBeenCalled();
      expect(integrationRepository.findByMetaUser).toHaveBeenCalledWith(
        ['facebook', 'instagram'],
        'fbuser-1',
        { organizationId: 'org-a', providerConfigId: 'cfg-a' },
      );
    });

    it('processes every matching org/config scope when configs share a secret', async () => {
      prisma.orgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-a', organizationId: 'org-a', identifier: 'facebook', clientSecret: 'enc:shared-secret' },
        { id: 'cfg-b', organizationId: 'org-b', identifier: 'facebook', clientSecret: 'enc:shared-secret' },
      ]);
      const channels = [
        integration({ id: 'int-a', organizationId: 'org-a', providerConfigId: 'cfg-a' }),
        integration({ id: 'int-b', organizationId: 'org-b', providerConfigId: 'cfg-b' }),
      ];
      integrationRepository.findByMetaUser.mockImplementation(
        async (_ids: string[], _uid: string, options: { organizationId?: string; providerConfigId?: string } = {}) =>
          channels.filter(
            (row) =>
              row.organizationId === options.organizationId &&
              row.providerConfigId === options.providerConfigId,
          ),
      );
      const parsed = await service.parseSignedRequest(
        sign('shared-secret', { user_id: 'fbuser-1', algorithm: 'HMAC-SHA256' }),
      );

      const result = await service.deauthorize(parsed!.family, parsed!.payload.user_id, parsed!.scopes);

      expect(result).toEqual({ channels: 2 });
      expect(integrationRepository.findByMetaUser).toHaveBeenCalledTimes(2);
      expect(integrationService.disconnectChannel).toHaveBeenCalledWith(
        'org-a',
        expect.objectContaining({ id: 'int-a' }),
      );
      expect(integrationService.disconnectChannel).toHaveBeenCalledWith(
        'org-b',
        expect.objectContaining({ id: 'int-b' }),
      );
    });
  });

  describe('requestDeletion', () => {
    it('soft-deletes posts, purges Meta-derived data, scrubs the channel, records status, returns the Meta shape', async () => {
      integrationRepository.findByMetaUser.mockResolvedValue([integration({})]);
      integrationService.getPostsForChannel.mockResolvedValue([{ group: 'g1' }, { group: 'g2' }]);

      const result = await service.requestDeletion('facebook', 'fbuser-1');

      expect(result.confirmation_code).toMatch(/^[A-Z2-9]{12}$/);
      expect(result.url).toBe(`https://app.example/integrations/social/meta/data-deletion?code=${result.confirmation_code}`);
      expect(postsService.deletePostForDataDeletion).toHaveBeenCalledWith('org-1', 'g1');
      expect(postsService.deletePostForDataDeletion).toHaveBeenCalledWith('org-1', 'g2');
      expect(postsService.deletePost).not.toHaveBeenCalled();

      const ops = prisma.$transaction.mock.calls[0][0].map((o: any) => o.op);
      expect(ops).toEqual([
        'plugs', 'socialComment', 'postAnalyticsSnapshot', 'analyticsSnapshot', 'analyticsAnomaly', 'analyticsAlertRule', 'integration',
      ]);
      const where = { organizationId: 'org-1', integrationId: 'int-1' };
      expect(prisma.socialComment.deleteMany).toHaveBeenCalledWith({ where });
      expect(prisma.analyticsAlertRule.deleteMany).toHaveBeenCalledWith({ where });
      expect(prisma.integration.update).toHaveBeenCalledWith({
        where: { id: 'int-1', organizationId: 'org-1' },
        data: expect.objectContaining({
          deletedAt: expect.any(Date),
          token: '',
          refreshToken: null,
          picture: null,
          profile: null,
          name: 'Removed (Meta data deletion)',
          customInstanceDetails: null,
        }),
      });
      expect(integrationManager.invalidateIntegrationListCache).toHaveBeenCalledWith('org-1');
      expect(auditService.create).toHaveBeenCalledWith(expect.objectContaining({ action: 'integration.deleted-by-provider' }));

      expect(ioRedis.set).toHaveBeenCalledWith(
        metaDeletionStatusKey(result.confirmation_code),
        expect.any(String),
        'EX',
        180 * 24 * 60 * 60,
      );
      expect(result.status).toMatchObject({ status: 'completed', family: 'facebook', channels: 1, notes: [] });
      expect(await service.deletionStatus(result.confirmation_code)).toMatchObject({ status: 'completed', channels: 1 });
    });

    it('deletes only rules scoped to the purged channel, leaving other channels and org-wide rules', async () => {
      integrationRepository.findByMetaUser.mockResolvedValue([integration({ id: 'int-1' })]);
      const rules = [
        { id: 'scoped', organizationId: 'org-1', integrationId: 'int-1' },
        { id: 'other-channel', organizationId: 'org-1', integrationId: 'int-2' },
        { id: 'org-wide', organizationId: 'org-1', integrationId: null },
        { id: 'other-org', organizationId: 'org-2', integrationId: 'int-1' },
      ];
      // Apply the deleteMany `where` to a rule table so the assertion covers
      // the outcome, not just that the call was made.
      prisma.analyticsAlertRule.deleteMany.mockImplementation(async ({ where }: any) => {
        let count = 0;
        for (let i = rules.length - 1; i >= 0; i--) {
          if (
            rules[i].organizationId === where.organizationId &&
            rules[i].integrationId === where.integrationId
          ) {
            rules.splice(i, 1);
            count++;
          }
        }
        return { count };
      });

      await service.requestDeletion('facebook', 'fbuser-1');

      expect(rules.map((rule) => rule.id)).toEqual(['other-channel', 'org-wide', 'other-org']);
    });

    it('still issues a completed status (0 channels) when nothing matches — Meta needs a code either way', async () => {
      const result = await service.requestDeletion('threads', 'nobody');
      expect(result.status).toMatchObject({ status: 'completed', channels: 0 });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('never deletes a Facebook-login account; it reports it in the status notes instead', async () => {
      usersRepository.getUserByProvider.mockResolvedValue({ id: 'user-9' });
      const result = await service.requestDeletion('facebook', 'fbuser-1');
      expect(usersRepository.getUserByProvider).toHaveBeenCalledWith('fbuser-1', 'FACEBOOK');
      expect(result.status.notes?.[0]).toContain('Facebook Login');
      expect(result.status.notes?.[0]).toContain('support@postmill.ai');
    });

    it('does not look for SSO accounts for non-Facebook families', async () => {
      await service.requestDeletion('threads', 'th-1');
      expect(usersRepository.getUserByProvider).not.toHaveBeenCalled();
    });

    it('removes imported snapshots through the data-deletion path and reports completed', async () => {
      integrationRepository.findByMetaUser.mockResolvedValue([integration({ providerIdentifier: 'threads' })]);
      integrationService.getPostsForChannel.mockResolvedValue([{ group: 'g1' }]);
      const remaining = new Set(['g1']);
      postsService.deletePostForDataDeletion.mockImplementation(async (_org: string, group: string) => {
        remaining.delete(group);
        return { error: false };
      });

      const result = await service.requestDeletion('threads', 'th-1');

      expect(remaining.size).toBe(0);
      expect(postsService.deletePostForDataDeletion).toHaveBeenCalledWith('org-1', 'g1');
      expect(postsService.deletePost).not.toHaveBeenCalled();
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(result.status).toMatchObject({ status: 'completed', channels: 1 });
      expect(result.status.completedAt).toEqual(expect.any(String));
    });

    it('includes soft-deleted channels so preserved imported snapshots are still purged', async () => {
      integrationRepository.findByMetaUser.mockResolvedValue([
        integration({ providerIdentifier: 'threads', deletedAt: new Date() }),
      ]);
      integrationService.getPostsForChannel.mockResolvedValue([{ group: 'g1' }]);

      const result = await service.requestDeletion('threads', 'th-1');

      expect(integrationRepository.findByMetaUser).toHaveBeenCalledWith(
        ['threads'],
        'th-1',
        { includeDeleted: true },
      );
      expect(postsService.deletePostForDataDeletion).toHaveBeenCalledWith('org-1', 'g1');
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(result.status).toMatchObject({ status: 'completed', channels: 1 });
    });

    it('reports failed, keeps the channel for retry, and attempts every group when a deletion fails', async () => {
      integrationRepository.findByMetaUser.mockResolvedValue([integration({})]);
      integrationService.getPostsForChannel.mockResolvedValue([{ group: 'g1' }, { group: 'g2' }]);
      postsService.deletePostForDataDeletion
        .mockRejectedValueOnce(new Error('inngest down'))
        .mockResolvedValueOnce({ error: false });

      const result = await service.requestDeletion('facebook', 'fbuser-1');

      expect(postsService.deletePostForDataDeletion).toHaveBeenCalledTimes(2);
      // The channel must stay discoverable so a retried callback can finish.
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(result.status).toMatchObject({ status: 'failed', channels: 1 });
      expect(result.status.completedAt).toBeUndefined();
      expect(result.status.notes?.join(' ')).toContain('Retry the data deletion request from Meta');
      expect(await service.deletionStatus(result.confirmation_code)).toMatchObject({ status: 'failed' });
    });

    it('reports failed when the channel purge itself fails', async () => {
      integrationRepository.findByMetaUser.mockResolvedValue([integration({})]);
      prisma.$transaction.mockRejectedValueOnce(new Error('db down'));

      const result = await service.requestDeletion('facebook', 'fbuser-1');

      expect(result.status).toMatchObject({ status: 'failed', channels: 1 });
      expect(result.status.completedAt).toBeUndefined();
      expect(auditService.create).not.toHaveBeenCalled();
    });

    it('purges every channel sharing an organization Meta app config within its org/config scope', async () => {
      prisma.orgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-shared', organizationId: 'org-1', identifier: 'instagram-standalone', clientSecret: 'enc:shared-ig-secret' },
      ]);
      const parsed = await service.parseSignedRequest(
        sign('shared-ig-secret', { user_id: 'iguser-1', algorithm: 'HMAC-SHA256' }),
      );
      expect(parsed).not.toBeNull();
      integrationRepository.findByMetaUser.mockResolvedValue([
        integration({
          id: 'int-1',
          providerIdentifier: 'instagram-standalone',
          providerConfigId: 'cfg-shared',
        }),
        integration({
          id: 'int-2',
          organizationId: 'org-1',
          providerIdentifier: 'instagram-standalone',
          providerConfigId: 'cfg-shared',
        }),
      ]);

      const result = await service.requestDeletion(parsed!.family, parsed!.payload.user_id, parsed!.scopes);

      expect(result.status).toMatchObject({ status: 'completed', channels: 2 });
      expect(integrationRepository.findByMetaUser).toHaveBeenCalledWith(
        ['instagram-standalone'],
        'iguser-1',
        {
          includeDeleted: true,
          organizationId: 'org-1',
          providerConfigId: 'cfg-shared',
        },
      );
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    });

    it('does not probe for or report Facebook-login accounts on a tenant-signed request', async () => {
      prisma.orgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-fb', organizationId: 'org-1', identifier: 'facebook', clientSecret: 'enc:org-fb-secret' },
      ]);
      const parsed = await service.parseSignedRequest(
        sign('org-fb-secret', { user_id: 'fbuser-1', algorithm: 'HMAC-SHA256' }),
      );
      expect(parsed?.scopes).toEqual([
        { organizationId: 'org-1', providerConfigId: 'cfg-fb', family: 'facebook' },
      ]);
      integrationRepository.findByMetaUser.mockResolvedValue([
        integration({ id: 'int-1', organizationId: 'org-1', providerConfigId: 'cfg-fb' }),
      ]);
      usersRepository.getUserByProvider.mockResolvedValue({ id: 'user-9' });

      const result = await service.requestDeletion(
        parsed!.family,
        parsed!.payload.user_id,
        parsed!.scopes,
      );

      expect(usersRepository.getUserByProvider).not.toHaveBeenCalled();
      expect(result.status).toMatchObject({ status: 'completed', channels: 1 });
      expect(result.status.notes ?? []).toEqual([]);
      expect(await service.deletionStatus(result.confirmation_code)).toMatchObject({
        status: 'completed',
        channels: 1,
      });
    });

    it('writes no status record when a tenant-signed request matches no channel', async () => {
      prisma.orgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-fb', organizationId: 'org-1', identifier: 'facebook', clientSecret: 'enc:org-fb-secret' },
      ]);
      const parsed = await service.parseSignedRequest(
        sign('org-fb-secret', { user_id: 'fbuser-1', algorithm: 'HMAC-SHA256' }),
      );
      expect(parsed?.scopes).toHaveLength(1);
      integrationRepository.findByMetaUser.mockResolvedValue([]);
      usersRepository.getUserByProvider.mockResolvedValue({ id: 'user-9' });
      vi.mocked(ioRedis.set).mockClear();

      const result = await service.requestDeletion(
        parsed!.family,
        parsed!.payload.user_id,
        parsed!.scopes,
      );

      expect(result.status).toMatchObject({ status: 'completed', channels: 0 });
      expect(usersRepository.getUserByProvider).not.toHaveBeenCalled();
      expect(ioRedis.set).not.toHaveBeenCalled();
      expect(redisStore.size).toBe(0);
      expect(await service.deletionStatus(result.confirmation_code)).toMatchObject({ status: 'unknown' });
    });

    it('does not let org A secret purge org B channel bound to a different config', async () => {
      prisma.orgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-a', organizationId: 'org-a', identifier: 'instagram-standalone', clientSecret: 'enc:org-a-secret' },
      ]);
      const orgBChannel = integration({
        id: 'int-b',
        organizationId: 'org-b',
        providerIdentifier: 'instagram-standalone',
        providerConfigId: 'cfg-b',
      });
      integrationRepository.findByMetaUser.mockImplementation(
        async (_ids: string[], _uid: string, options: { organizationId?: string; providerConfigId?: string } = {}) =>
          [orgBChannel].filter(
            (row) =>
              (!options.organizationId ||
                (row.organizationId === options.organizationId &&
                  row.providerConfigId === options.providerConfigId)),
          ),
      );
      const parsed = await service.parseSignedRequest(
        sign('org-a-secret', { user_id: 'iguser-1', algorithm: 'HMAC-SHA256' }),
      );

      const result = await service.requestDeletion(parsed!.family, parsed!.payload.user_id, parsed!.scopes);

      expect(result.status).toMatchObject({ status: 'completed', channels: 0 });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(integrationRepository.findByMetaUser).toHaveBeenCalledWith(
        ['instagram-standalone'],
        'iguser-1',
        {
          includeDeleted: true,
          organizationId: 'org-a',
          providerConfigId: 'cfg-a',
        },
      );
    });
  });

  describe('deletionStatus', () => {
    it('is unknown for an unseen or malformed code and case-insensitive for a known one', async () => {
      expect(await service.deletionStatus('NOPE12345678')).toEqual({ code: 'NOPE12345678', status: 'unknown' });
      expect(await service.deletionStatus('../etc')).toMatchObject({ status: 'unknown' });
      redisStore.set(metaDeletionStatusKey('ABCDEFGH2345'), JSON.stringify({ code: 'ABCDEFGH2345', status: 'completed', channels: 2 }));
      expect(await service.deletionStatus('abcdefgh2345')).toMatchObject({ status: 'completed', channels: 2 });
    });
  });
});
