import { describe, it, expect, vi } from 'vitest';

vi.mock('@sentry/nestjs', () => ({ metrics: { count: vi.fn() } }));
// Keep file-type detection inert in controller unit tests.
vi.mock('file-type', () => ({ fromBuffer: vi.fn() }));

import { HttpException } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { PublicIntegrationsController } from './public.integrations.controller';
import { DefaultNotConfiguredError } from '@postmill-ai/nestjs-libraries/ai/defaults/ai-defaults.service';
import { CapabilityNotAvailable } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { RefreshToken } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import {
  decodePublicPostsCursor,
  encodePublicPostsCursor,
} from '@postmill-ai/nestjs-libraries/database/prisma/posts/public.posts.cursor';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { getVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';

describe('PublicIntegrationsController.findSlot', () => {
  const org = { id: 'org-1' } as any;
  const postsService = {
    findFreeDateTime: vi.fn().mockResolvedValue('2026-06-01T01:20:00'),
  };
  const ctrl = new (PublicIntegrationsController as any)(
    {},
    postsService,
    {},
    {},
    {},
    {},
    {},
    {},
    {}
  );

  it('registers an org-wide route for the no-argument SDK call', () => {
    expect(
      Reflect.getMetadata(
        PATH_METADATA,
        PublicIntegrationsController.prototype.findSlot
      )
    ).toBe('/find-slot');
  });

  it('finds a slot across all integrations when no id is supplied', async () => {
    await expect(ctrl.findSlot(org)).resolves.toEqual({
      date: '2026-06-01T01:20:00',
    });
    expect(postsService.findFreeDateTime).toHaveBeenCalledWith('org-1', {
      integrationIds: undefined,
    });
  });

  it('keeps the single-integration route and filter', async () => {
    await ctrl.findSlotIntegration(org, 'int-1');
    expect(postsService.findFreeDateTime).toHaveBeenCalledWith('org-1', {
      integrationIds: ['int-1'],
    });
  });
});

describe('PublicIntegrationsController.getPosts — J2 pagination cap', () => {
  const org = { id: 'org-1' } as any;

  const makeWithPosts = (all: any[]) => {
    const postsService = { getPosts: vi.fn().mockResolvedValue(all) };
    const ctrl = new (PublicIntegrationsController as any)(
      {}, // integrationService
      postsService,
      {}, // fileService
      {}, // notificationService
      {}, // integrationManager
      {}, // refreshIntegrationService
      {}, // storageService
      {}, // aiDefaults
      {}, // aiMediaService
    );
    return { ctrl, all, postsService };
  };

  const make = (count: number) =>
    makeWithPosts(
      Array.from({ length: count }, (_, i) => ({
        id: `p-${i}`,
        publishDate: new Date(Date.UTC(2026, 5, 1, 9, 0, 0) + i * 60_000),
        integration: { id: 'int-1' },
      }))
    );

  const query = (extra: Record<string, any> = {}) =>
    ({ startDate: 'x', endDate: 'y', ...extra }) as any;

  it('caps the default response at the hard max and returns numeric cursor plus additive nextCursor', async () => {
    const { ctrl, all } = make(250);
    const res = await ctrl.getPosts(org, query());
    expect(res.posts).toHaveLength(100);
    expect(res.cursor).toBe(100);
    expect(typeof res.nextCursor).toBe('string');
    expect(decodePublicPostsCursor(res.nextCursor)).toEqual({
      publishDateMs: all[99].publishDate.getTime(),
      id: all[99].id,
    });
  });

  it('returns both cursors when paging is explicitly requested', async () => {
    const { ctrl } = make(250);
    const res = await ctrl.getPosts(org, query({ limit: 100 }));
    expect(res.posts).toHaveLength(100);
    expect(res.cursor).toBe(100);
    expect(typeof res.nextCursor).toBe('string');
  });

  it('advances the numeric cursor for legacy numeric cursor requests', async () => {
    const { ctrl, all, postsService } = make(51);
    const pageQuery = query({ limit: 50, cursor: 5 });

    const res = await ctrl.getPosts(org, pageQuery);

    expect(res.posts).toHaveLength(50);
    expect(res.cursor).toBe(55);
    expect(res.nextCursor).toBe(encodePublicPostsCursor(all[49]));
    expect(postsService.getPosts).toHaveBeenCalledWith(org.id, pageQuery, {
      complete: true,
    });
  });

  it('accepts the additive nextCursor keyset cursor on input', async () => {
    const { ctrl, all, postsService } = make(51);
    const nextCursor = encodePublicPostsCursor(all[5]);
    const pageQuery = query({ limit: 50, nextCursor });

    const res = await ctrl.getPosts(org, pageQuery);

    expect(res.posts).toHaveLength(50);
    expect(res.cursor).toBeNull();
    expect(res.nextCursor).toBe(encodePublicPostsCursor(all[49]));
    expect(postsService.getPosts).toHaveBeenCalledWith(org.id, pageQuery, {
      complete: true,
    });
  });

  it('leaves cursor null on a later nextCursor page even with limit 100', async () => {
    const { ctrl, all, postsService } = make(350);
    postsService.getPosts.mockResolvedValue(all.slice(100, 201));
    const nextCursor = encodePublicPostsCursor(all[99]);

    const res = await ctrl.getPosts(org, query({ limit: 100, nextCursor }));

    expect(res.posts).toHaveLength(100);
    expect(res.cursor).toBeNull();
    expect(res.nextCursor).toBe(encodePublicPostsCursor(all[199]));
  });

  it('leaves cursor null when both cursor and nextCursor are supplied', async () => {
    const { ctrl, all } = make(51);
    const nextCursor = encodePublicPostsCursor(all[5]);

    const res = await ctrl.getPosts(
      org,
      query({ limit: 50, cursor: 5, nextCursor })
    );

    expect(res.posts).toHaveLength(50);
    expect(res.cursor).toBeNull();
    expect(res.nextCursor).toBe(encodePublicPostsCursor(all[49]));
  });

  it('nulls both cursors on the last page', async () => {
    const { ctrl } = make(50);
    const res = await ctrl.getPosts(org, query({ limit: 50 }));
    expect(res.posts).toHaveLength(50);
    expect(res.cursor).toBeNull();
    expect(res.nextCursor).toBeNull();
  });

  it('always returns the paged { posts, cursor, nextCursor } shape, even with no paging params', async () => {
    const { ctrl, all } = make(12);
    const res = await ctrl.getPosts(org, query());
    expect(res.posts).toEqual(all);
    expect(res.cursor).toBeNull();
    expect(res.nextCursor).toBeNull();
  });

  it('forwards the additive nextCursor keyset cursor through the complete-window repository path', async () => {
    const { ctrl, all, postsService } = make(101);
    const nextCursor = encodePublicPostsCursor(all[0]);
    const pageQuery = query({ limit: 100, nextCursor });

    const res = await ctrl.getPosts(org, pageQuery);

    expect(res.posts).toEqual(all.slice(0, 100));
    expect(res.cursor).toBeNull();
    expect(res.nextCursor).toBe(encodePublicPostsCursor(all[99]));
    expect(postsService.getPosts).toHaveBeenCalledWith(org.id, pageQuery, { complete: true });
  });

  it('exposes every destination and keeps releaseURL a single valid URL', async () => {
    const releaseURL =
      'https://www.reddit.com/r/a/comments/1/post/,https://www.reddit.com/r/b/comments/2/post/';
    const { ctrl } = makeWithPosts([
      { id: 'post-1', integration: { id: 'int-1' }, releaseURL },
    ]);

    const res = await ctrl.getPosts(org, query());

    expect(res.posts[0].releaseURL).toBe(
      'https://www.reddit.com/r/a/comments/1/post/'
    );
    expect(res.posts[0].releaseURLs).toEqual([
      'https://www.reddit.com/r/a/comments/1/post/',
      'https://www.reddit.com/r/b/comments/2/post/',
    ]);
  });

  it('returns a one-entry releaseURLs for a single destination and none without a URL', async () => {
    const { ctrl } = makeWithPosts([
      { id: 'one', integration: { id: 'int-1' }, releaseURL: 'https://x.com/a/status/1' },
      { id: 'none', integration: { id: 'int-1' }, releaseURL: null },
    ]);

    const res = await ctrl.getPosts(org, query());

    expect(res.posts[0].releaseURLs).toEqual(['https://x.com/a/status/1']);
    expect(res.posts[1]).not.toHaveProperty('releaseURLs');
    expect(res.posts[1].releaseURL).toBeNull();
  });

  it('omits channel-less drafts from the stable public response', async () => {
    const { ctrl } = makeWithPosts([
      { id: 'post-1', integration: { id: 'int-1' } },
      { id: 'draft-1', state: 'DRAFT', integration: null },
    ]);

    const res = await ctrl.getPosts(org, query());

    expect(res.posts).toEqual([
      { id: 'post-1', integration: { id: 'int-1' } },
    ]);
    expect(res.cursor).toBeNull();
    expect(res.nextCursor).toBeNull();
  });
});

describe('PublicIntegrationsController.deletePost — 4.2b unknown-id guard', () => {
  const org = { id: 'org-1' } as any;

  const make = (getPost: any) => {
    const postsService = {
      getPost: vi.fn().mockResolvedValue(getPost),
      deletePost: vi.fn().mockResolvedValue({ deleted: true }),
    };
    const ctrl = new (PublicIntegrationsController as any)(
      {}, postsService, {}, {}, {}, {}, {}, {}, {}
    );
    return { ctrl, postsService };
  };

  it('throws 404 (not 500) for an unknown/foreign id', async () => {
    const { ctrl, postsService } = make(null);
    await expect(ctrl.deletePost(org, 'missing')).rejects.toThrow(
      expect.objectContaining({ status: 404 })
    );
    expect(postsService.deletePost).not.toHaveBeenCalled();
  });

  it('deletes by group when the post exists', async () => {
    const { ctrl, postsService } = make({ group: 'grp-1' });
    await ctrl.deletePost(org, 'p-1');
    expect(postsService.deletePost).toHaveBeenCalledWith('org-1', 'grp-1');
  });
});

describe('PublicIntegrationsController.changePostStatus — imported post guard', () => {
  it('rejects an imported published post before changing state or dispatching a workflow', async () => {
    const postRepository = {
      getPostById: vi.fn().mockResolvedValue({
        id: 'imported-1',
        creationMethod: 'IMPORT',
        state: 'PUBLISHED',
        publishDate: new Date('2030-01-01T00:00:00.000Z'),
        integration: { providerIdentifier: 'x', providerVersion: 'v1' },
      }),
      changeState: vi.fn(),
    };
    const postsService = new PostsService(
      postRepository as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const startWorkflow = vi.spyOn(postsService, 'startWorkflow').mockResolvedValue(undefined);
    const permissionsService = {
      check: vi.fn().mockResolvedValue({ can: () => true }),
    };
    const ctrl = new PublicIntegrationsController(
      {} as any,
      postsService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      permissionsService as any,
    );

    await expect(
      ctrl.changePostStatus({ id: 'org-1' } as any, 'imported-1', { status: 'schedule' }),
    ).rejects.toMatchObject({ status: 400, message: 'Imported posts are read-only' });
    expect(postRepository.changeState).not.toHaveBeenCalled();
    expect(startWorkflow).not.toHaveBeenCalled();
  });
});

describe('PublicIntegrationsController.changePostStatus — KAN-2754 public scheduling', () => {
  const make = (post: any) => {
    const postRepository = {
      getPostById: vi.fn().mockResolvedValue(post),
      getPostsByGroup: vi.fn().mockResolvedValue([]),
      changePostStatus: vi.fn().mockResolvedValue(1),
    };
    const postsService = new PostsService(
      postRepository as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const startWorkflow = vi
      .spyOn(postsService, 'startWorkflow')
      .mockResolvedValue(undefined);
    const validatePosts = vi
      .spyOn(postsService, 'validatePosts')
      .mockResolvedValue([]);
    const permissionsService = {
      check: vi.fn().mockResolvedValue({ can: () => true }),
    };
    const ctrl = new PublicIntegrationsController(
      {} as any,
      postsService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      permissionsService as any,
    );
    return { ctrl, postRepository, startWorkflow, validatePosts };
  };

  it('re-queues a failed ERROR post whose publishDate has passed', async () => {
    const { ctrl, postRepository, startWorkflow, validatePosts } = make({
      id: 'failed-1',
      state: 'ERROR',
      publishDate: new Date('2020-01-01T00:00:00.000Z'),
      integration: {
        id: 'int-1',
        providerIdentifier: 'youtube',
        providerVersion: 'v1',
      },
    });

    await expect(
      ctrl.changePostStatus({ id: 'org-1' } as any, 'failed-1', {
        status: 'schedule',
      })
    ).resolves.toEqual({ id: 'failed-1', state: 'QUEUE' });
    expect(postRepository.changePostStatus).toHaveBeenCalledWith(
      'failed-1',
      'QUEUE',
      'org-1',
      expect.any(Date)
    );
    expect(validatePosts).not.toHaveBeenCalled();
    expect(startWorkflow).toHaveBeenCalledWith(
      'youtube',
      'failed-1',
      'org-1',
      'QUEUE',
      'v1'
    );
  });

  it('still returns 400 for a DRAFT with a past publishDate', async () => {
    const { ctrl, postRepository, startWorkflow } = make({
      id: 'draft-1',
      state: 'DRAFT',
      publishDate: new Date('2020-01-01T00:00:00.000Z'),
      integration: { id: 'int-1', providerIdentifier: 'youtube' },
    });

    await expect(
      ctrl.changePostStatus({ id: 'org-1' } as any, 'draft-1', {
        status: 'schedule',
      })
    ).rejects.toMatchObject({
      status: 400,
      message:
        'Cannot schedule a post in the past. Choose a future date before scheduling.',
    });
    expect(postRepository.changePostStatus).not.toHaveBeenCalled();
    expect(startWorkflow).not.toHaveBeenCalled();
  });
});

describe('PublicIntegrationsController.deleteChannel', () => {
  const org = { id: 'org-1' } as any;

  const make = () => {
    const integrationService = {
      deleteChannel: vi.fn().mockResolvedValue({ id: 'int-1' }),
    };
    const postsService = {
      deletePostsForChannel: vi.fn().mockResolvedValue(undefined),
    };
    const ctrl = new (PublicIntegrationsController as any)(
      integrationService,
      postsService,
      {},
      {},
      {},
      {},
      {},
      {},
      {}
    );
    return { ctrl, integrationService, postsService };
  };

  it('cleans up the channel posts before soft-deleting the channel', async () => {
    const { ctrl, integrationService, postsService } = make();

    await expect(ctrl.deleteChannel(org, 'int-1')).resolves.toEqual({
      id: 'int-1',
    });

    expect(postsService.deletePostsForChannel).toHaveBeenCalledWith(
      'org-1',
      'int-1'
    );
    expect(integrationService.deleteChannel).toHaveBeenCalledWith(
      'org-1',
      'int-1'
    );
  });

  it('surfaces post cleanup failures and leaves the channel intact', async () => {
    const { ctrl, integrationService, postsService } = make();
    postsService.deletePostsForChannel.mockRejectedValue(
      new Error('post cleanup failed')
    );

    await expect(ctrl.deleteChannel(org, 'int-1')).rejects.toThrow(
      'post cleanup failed'
    );

    expect(integrationService.deleteChannel).not.toHaveBeenCalled();
  });
});

describe('PublicIntegrationsController.createPost — 4.2d disabled-channel guard', () => {
  const org = { id: 'org-1' } as any;

  const make = (channel: any) => {
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(channel),
    };
    const postsService = {
      validateAndCreatePost: vi.fn().mockResolvedValue({ id: 'grp' }),
    };
    const ctrl = new (PublicIntegrationsController as any)(
      integrationService, postsService, {}, {}, {}, {}, {}, {}, {}
    );
    return { ctrl, integrationService, postsService };
  };

  const body = (type: string) =>
    ({ type, posts: [{ integration: { id: 'int-1' } }] }) as any;

  it('rejects a schedule onto a refresh-needed channel with 400', async () => {
    const { ctrl, postsService } = make({
      id: 'int-1',
      name: 'X',
      disabled: false,
      refreshNeeded: true,
    });
    await expect(ctrl.createPost(org, body('schedule'))).rejects.toThrow(
      expect.objectContaining({ status: 400 })
    );
    expect(postsService.validateAndCreatePost).not.toHaveBeenCalled();
  });

  it('allows a draft even onto a disconnected channel', async () => {
    const { ctrl, postsService } = make({
      id: 'int-1',
      name: 'X',
      disabled: true,
      refreshNeeded: false,
    });
    await ctrl.createPost(org, body('draft'));
    expect(postsService.validateAndCreatePost).toHaveBeenCalled();
  });

  it('allows a schedule onto a healthy channel', async () => {
    const { ctrl, postsService } = make({
      id: 'int-1',
      name: 'X',
      disabled: false,
      refreshNeeded: false,
    });
    await ctrl.createPost(org, body('schedule'));
    expect(postsService.validateAndCreatePost).toHaveBeenCalled();
  });

  // KAN-715: the documented Idempotency-Key used to be ignored entirely.
  it('forwards the Idempotency-Key header to the service', async () => {
    const { ctrl, postsService } = make({
      id: 'int-1',
      name: 'X',
      disabled: false,
      refreshNeeded: false,
    });
    const rawBody = body('schedule');

    await ctrl.createPost(org, rawBody, 'key-1');

    expect(postsService.validateAndCreatePost).toHaveBeenCalledWith(
      'org-1',
      rawBody,
      'API',
      true,
      undefined,
      'key-1'
    );
  });

  it('passes undefined when the header is absent', async () => {
    const { ctrl, postsService } = make({
      id: 'int-1',
      name: 'X',
      disabled: false,
      refreshNeeded: false,
    });
    const rawBody = body('schedule');

    await ctrl.createPost(org, rawBody);

    expect(postsService.validateAndCreatePost).toHaveBeenCalledWith(
      'org-1',
      rawBody,
      'API',
      true,
      undefined,
      undefined
    );
  });
});

describe('PublicIntegrationsController.integration-trigger — 4.2c bounded refresh loop', () => {
  const org = { id: 'org-1' } as any;

  it('caps refresh retries and throws 502 instead of looping forever', async () => {
    const search = vi.fn().mockRejectedValue(new RefreshToken('x', '{}', ''));
    const provider = { identifier: 'x', refreshWait: false, search };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue({
        id: 'int-1',
        providerIdentifier: 'x',
        token: 'tok',
        internalId: 'iid',
      }),
      disconnectChannel: vi.fn(),
    };
    const integrationManager = {
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
      getAllTools: vi.fn().mockReturnValue({ x: [{ methodName: 'search' }] }),
    };
    // refresh keeps handing back a token, so without a cap the loop would spin forever.
    const refreshIntegrationService = {
      refresh: vi.fn().mockResolvedValue({ accessToken: 'new-token' }),
    };

    const ctrl = new (PublicIntegrationsController as any)(
      integrationService,
      {}, // postsService
      {}, // fileService
      {}, // notificationService
      integrationManager,
      refreshIntegrationService,
      {}, // storageService
      {}, // aiDefaults
      {}, // aiMediaService
      {}, // permissionsService
      { resolve: vi.fn().mockResolvedValue(undefined) } // channelEgressService
    );

    await expect(
      ctrl.triggerIntegrationTool(org, 'int-1', { methodName: 'search', data: {} })
    ).rejects.toThrow(expect.objectContaining({ status: 502 }));

    // attempts: 0, 1, 2 → MAX_REFRESH_RETRIES(2)+1 = 3 provider calls, then 502.
    expect(search).toHaveBeenCalledTimes(3);
    expect(refreshIntegrationService.refresh).toHaveBeenCalledTimes(2);
  });

  it('forwards the channel-bound config credentials to a Discord tool', async () => {
    const integration = {
      id: 'int-1',
      providerIdentifier: 'discord',
      token: 'tok',
      internalId: 'guild-1',
      providerConfigId: 'cfg-2',
    };
    const clientInformation = {
      client_id: 'second-id',
      client_secret: 'second-secret',
      instanceUrl: '',
      token: 'second-bot-token',
    };
    const channels = vi.fn().mockResolvedValue([]);
    const provider = { identifier: 'discord', channels };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
    };
    const integrationManager = {
      requireClientInformation: vi.fn().mockResolvedValue(clientInformation),
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
      getAllTools: vi.fn().mockReturnValue({
        discord: [{ methodName: 'channels' }],
      }),
    };
    const ctrl = new (PublicIntegrationsController as any)(
      integrationService,
      {}, // postsService
      {}, // fileService
      {}, // notificationService
      integrationManager,
      {}, // refreshIntegrationService
      {}, {}, {}
    );

    const result = await ctrl.triggerIntegrationTool(org, 'int-1', {
      methodName: 'channels',
      data: {},
    });

    expect(integrationManager.requireClientInformation).toHaveBeenCalledWith(
      'discord',
      'org-1',
      'cfg-2'
    );
    expect(channels).toHaveBeenCalledWith(
      'tok',
      {},
      'guild-1',
      integration,
      clientInformation
    );
    expect(result).toEqual({ output: [] });
  });

  it('rejects a registered tool whose provider property is not callable', async () => {
    const provider = {
      identifier: 'x',
      refreshWait: false,
      search: 'not-a-function',
    };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue({
        id: 'int-1',
        providerIdentifier: 'x',
        token: 'tok',
        internalId: 'iid',
      }),
      disconnectChannel: vi.fn(),
    };
    const integrationManager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
      getAllTools: vi.fn().mockReturnValue({ x: [{ methodName: 'search' }] }),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
    };
    const refreshIntegrationService = {
      refresh: vi.fn(),
    };
    const ctrl = new (PublicIntegrationsController as any)(
      integrationService,
      {}, // postsService
      {}, // fileService
      {}, // notificationService
      integrationManager,
      refreshIntegrationService,
      {}, {}, {}
    );

    await expect(
      ctrl.triggerIntegrationTool(org, 'int-1', {
        methodName: 'search',
        data: {},
      })
    ).rejects.toThrow(expect.objectContaining({ status: 400 }));

    expect(refreshIntegrationService.refresh).not.toHaveBeenCalled();
  });
});

describe('PublicIntegrationsController.integration-trigger — channel VPN egress', () => {
  const org = { id: 'org-1' } as any;
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerIdentifier: 'x',
    providerConfigId: 'cfg-1',
    internalId: 'iid',
    token: 'tok',
  };

  const make = (dispatcher: any) => {
    let seen: unknown;
    const search = vi.fn(async () => {
      seen = getVpnDispatcher();
      return { ok: true };
    });
    const provider = { identifier: 'x', refreshWait: false, search };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
      disconnectChannel: vi.fn(),
    };
    const integrationManager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
      getAllTools: vi.fn().mockReturnValue({ x: [{ methodName: 'search' }] }),
    };
    const channelEgressService = {
      resolve: vi.fn().mockResolvedValue(dispatcher),
    };
    const ctrl = new (PublicIntegrationsController as any)(
      integrationService,
      {}, // postsService
      {}, // fileService
      {}, // notificationService
      integrationManager,
      { refresh: vi.fn() }, // refreshIntegrationService
      {}, // storageService
      {}, // aiDefaults
      {}, // aiMediaService
      {}, // permissionsService
      channelEgressService
    );
    return { ctrl, seen: () => seen, channelEgressService };
  };

  it('runs the whitelisted tool call inside the channel dispatcher', async () => {
    const dispatcher = { tag: 'vpn' } as any;
    const { ctrl, seen, channelEgressService } = make(dispatcher);

    const result = await ctrl.triggerIntegrationTool(org, 'int-1', {
      methodName: 'search',
      data: {},
    });

    expect(result).toEqual({ output: { ok: true } });
    expect(seen()).toBe(dispatcher);
    expect(channelEgressService.resolve).toHaveBeenCalledWith(integration);
  });

  it('keeps direct egress when the channel has no VPN dispatcher', async () => {
    const { ctrl, seen } = make(undefined);

    await ctrl.triggerIntegrationTool(org, 'int-1', {
      methodName: 'search',
      data: {},
    });

    expect(seen()).toBeUndefined();
  });
});

describe('PublicIntegrationsController.generate-video — media-job-native public contract', () => {
  const org = { id: 'org-1' } as any;
  const user = { id: 'user-1' } as any;

  const make = (overrides: {
    textToVideo?: string;
    imageToVideo?: string;
    videoToVideo?: string;
    orientationApplied?: boolean;
  } = {}) => {
    const applied = overrides.orientationApplied ?? true;
    const aiDefaults = {
      textToVideoResult: vi.fn().mockResolvedValue({
        artifact: overrides.textToVideo ?? 'job-tts',
        orientationApplied: applied,
      }),
      imageToVideoResult: vi.fn().mockResolvedValue({
        artifact: overrides.imageToVideo ?? 'job-i2v',
        orientationApplied: applied,
      }),
      videoToVideoResult: vi.fn().mockResolvedValue({
        artifact: overrides.videoToVideo ?? 'job-v2v',
        orientationApplied: applied,
      }),
    };
    const aiMediaService = {};
    const campaignsService = {};
    const ctrl = new (PublicIntegrationsController as any)(
      {}, {}, {}, {}, {}, {}, {}, aiDefaults, aiMediaService
    );
    return { ctrl, aiDefaults };
  };

  // Public contract (v1): the media-job-native shape { id, status, artifactUrl,
  // provider, error } — aligned with the authenticated GET /media/jobs/:id
  // surface. `artifactUrl` is the finished video URL ONLY when
  // status === 'completed'; when 'pending' the client polls
  // GET /public/v1/generate-video/:id until a terminal state.

  it('threads the authenticated API-key owner into the async job', async () => {
    const { ctrl, aiDefaults } = make({ textToVideo: 'job-123' });
    await ctrl.generateVideo(org, user, {
      type: 'text-to-video',
      output: 'vertical',
      customParams: { prompt: 'a cat' },
    });
    // The job ledger stores this id so the completed/failed job's notice can be
    // targeted at the member who initiated the paid render.
    expect(aiDefaults.textToVideoResult).toHaveBeenCalledWith('org-1', 'a cat', {
      orientation: 'vertical',
      userId: 'user-1',
    });
  });

  it('PENDING: queued async job returns the job id with a pending status', async () => {
    const { ctrl, aiDefaults } = make({ textToVideo: 'job-123' });
    const res = await ctrl.generateVideo(org, user, {
      type: 'text-to-video',
      output: 'vertical',
      customParams: { prompt: 'a cat' },
    });
    expect(res).toEqual({
      id: 'job-123',
      status: 'pending',
      artifactUrl: null, // never a URL while pending
      provider: null,
      error: null,
      outputOrientationApplied: true,
    });
    expect(aiDefaults.textToVideoResult).toHaveBeenCalledWith(
      'org-1',
      'a cat',
      {
        orientation: 'vertical',
        userId: 'user-1',
      },
    );
  });

  it('COMPLETED: synchronous URL fallback returns artifactUrl=URL, status=completed, null id', async () => {
    const { ctrl } = make({ textToVideo: 'https://cdn/fallback.png' });
    const res = await ctrl.generateVideo(org, user, {
      type: 'text-to-video',
      output: 'vertical',
      customParams: { prompt: 'a cat' },
    });
    expect(res).toEqual({
      id: null, // no job row exists for a synchronous completion
      status: 'completed',
      artifactUrl: 'https://cdn/fallback.png',
      provider: null,
      error: null,
      outputOrientationApplied: true,
    });
  });

  it('routes imageUrl to image-to-video (pending contract)', async () => {
    const { ctrl, aiDefaults } = make({ imageToVideo: 'job-i2v' });
    const res = await ctrl.generateVideo(org, user, {
      type: 'text-to-video',
      output: 'vertical',
      customParams: { prompt: 'a cat', imageUrl: 'https://cdn/frame.png' },
    });
    expect(res).toEqual({
      id: 'job-i2v',
      status: 'pending',
      artifactUrl: null,
      provider: null,
      error: null,
      outputOrientationApplied: true,
    });
    expect(aiDefaults.imageToVideoResult).toHaveBeenCalledWith(
      'org-1',
      'a cat',
      'https://cdn/frame.png',
      { orientation: 'vertical', userId: 'user-1' },
    );
  });

  it('routes an explicit image-to-video type with imageUrl to imageToVideo', async () => {
    const { ctrl, aiDefaults } = make({ imageToVideo: 'job-i2v' });
    const res = await ctrl.generateVideo(org, user, {
      type: 'image-to-video',
      output: 'vertical',
      customParams: { prompt: 'a cat', imageUrl: 'https://cdn/frame.png' },
    });
    expect(res).toEqual({
      id: 'job-i2v',
      status: 'pending',
      artifactUrl: null,
      provider: null,
      error: null,
      outputOrientationApplied: true,
    });
    expect(aiDefaults.imageToVideoResult).toHaveBeenCalledWith(
      'org-1',
      'a cat',
      'https://cdn/frame.png',
      { orientation: 'vertical', userId: 'user-1' },
    );
  });

  it('rejects image-to-video without an imageUrl before invoking any provider', async () => {
    const { ctrl, aiDefaults } = make();
    await expect(
      ctrl.generateVideo(org, user, {
        type: 'image-to-video',
        output: 'vertical',
        customParams: { prompt: 'Animate this' },
      }),
    ).rejects.toThrow(expect.objectContaining({ status: 400 }));

    expect(aiDefaults.imageToVideoResult).not.toHaveBeenCalled();
    expect(aiDefaults.textToVideoResult).not.toHaveBeenCalled();
    expect(aiDefaults.videoToVideoResult).not.toHaveBeenCalled();
  });

  it('rejects video-to-video without a videoUrl before invoking any provider', async () => {
    const { ctrl, aiDefaults } = make();
    await expect(
      ctrl.generateVideo(org, user, {
        type: 'video-to-video',
        output: 'horizontal',
        customParams: { prompt: 'Restyle this' },
      }),
    ).rejects.toThrow(expect.objectContaining({ status: 400 }));

    expect(aiDefaults.imageToVideoResult).not.toHaveBeenCalled();
    expect(aiDefaults.textToVideoResult).not.toHaveBeenCalled();
    expect(aiDefaults.videoToVideoResult).not.toHaveBeenCalled();
  });

  it('treats a whitespace-only source URL as missing', async () => {
    const { ctrl, aiDefaults } = make();
    await expect(
      ctrl.generateVideo(org, user, {
        type: 'image-to-video',
        output: 'vertical',
        customParams: { prompt: 'Animate this', imageUrl: '   ' },
      }),
    ).rejects.toThrow(expect.objectContaining({ status: 400 }));
    expect(aiDefaults.imageToVideoResult).not.toHaveBeenCalled();
  });

  it('routes videoUrl to video-to-video (pending contract)', async () => {
    const { ctrl, aiDefaults } = make({ videoToVideo: 'job-v2v' });
    const res = await ctrl.generateVideo(org, user, {
      type: 'video-to-video',
      output: 'horizontal',
      customParams: { prompt: 'make it cinematic', videoUrl: 'https://cdn/src.mp4' },
    });
    expect(res).toEqual({
      id: 'job-v2v',
      status: 'pending',
      artifactUrl: null,
      provider: null,
      error: null,
      outputOrientationApplied: true,
    });
    expect(aiDefaults.videoToVideoResult).toHaveBeenCalledWith(
      'org-1',
      'make it cinematic',
      'https://cdn/src.mp4',
      { orientation: 'horizontal', userId: 'user-1' },
    );
  });

  it('forwards vertical and horizontal as distinct downstream orientations', async () => {
    const { ctrl, aiDefaults } = make();
    const run = (output: 'vertical' | 'horizontal') =>
      ctrl.generateVideo(org, user, {
        type: 'text-to-video',
        output,
        customParams: { prompt: 'a cat' },
      });

    await run('vertical');
    await run('horizontal');

    expect(aiDefaults.textToVideoResult.mock.calls).toEqual([
      ['org-1', 'a cat', { orientation: 'vertical', userId: 'user-1' }],
      ['org-1', 'a cat', { orientation: 'horizontal', userId: 'user-1' }],
    ]);
  });

  it('reports outputOrientationApplied=false when the provider cannot set the frame', async () => {
    const { ctrl } = make({ orientationApplied: false });
    const res = await ctrl.generateVideo(org, user, {
      type: 'image-to-video',
      output: 'vertical',
      customParams: { prompt: 'avatar', imageUrl: 'https://cdn/frame.png' },
    });
    expect(res.outputOrientationApplied).toBe(false);
  });

  // The API-key-reachable poll route for the async job above — same contract.
  const makePoll = (job: any) => {
    const aiMediaService = { getJob: vi.fn().mockResolvedValue(job) };
    const ctrl = new (PublicIntegrationsController as any)(
      {}, {}, {}, {}, {}, {}, {}, {}, aiMediaService
    );
    return { ctrl, aiMediaService };
  };

  it('POLL pending: GET /generate-video/:id reports pending with a null artifactUrl', async () => {
    const { ctrl } = makePoll({
      id: 'job-123',
      status: 'pending',
      artifactUrl: 'pending://provider-ref',
      provider: 'mock-video',
      error: null,
      organizationId: 'org-1',
    });
    const res = await ctrl.getGenerateVideoJob(org, 'job-123');
    expect(res).toEqual({
      id: 'job-123',
      status: 'pending',
      artifactUrl: null,
      provider: 'mock-video',
      error: null,
      outputOrientationApplied: null,
    });
  });

  it('POLL normalizes non-terminal provider states (processing/landing) to pending', async () => {
    const { ctrl } = makePoll({
      id: 'job-123',
      status: 'processing',
      artifactUrl: 'pending://provider-ref',
      provider: 'mock-video',
      error: null,
      organizationId: 'org-1',
    });
    const res = await ctrl.getGenerateVideoJob(org, 'job-123');
    expect(res.status).toBe('pending');
    expect(res.artifactUrl).toBeNull();
  });

  it('POLL completed: GET /generate-video/:id returns the finished artifactUrl', async () => {
    const { ctrl } = makePoll({
      id: 'job-123',
      status: 'completed',
      artifactUrl: 'https://cdn/out.mp4',
      provider: 'mock-video',
      error: null,
      organizationId: 'org-1',
    });
    const res = await ctrl.getGenerateVideoJob(org, 'job-123');
    expect(res).toEqual({
      id: 'job-123',
      status: 'completed',
      artifactUrl: 'https://cdn/out.mp4',
      provider: 'mock-video',
      error: null,
      outputOrientationApplied: null,
    });
  });

  it('POLL failed: GET /generate-video/:id is terminal — null artifactUrl + error', async () => {
    const { ctrl } = makePoll({
      id: 'job-123',
      status: 'failed',
      artifactUrl: null,
      provider: 'mock-video',
      error: 'provider rejected the prompt',
      organizationId: 'org-1',
    });
    const res = await ctrl.getGenerateVideoJob(org, 'job-123');
    expect(res.status).toBe('failed');
    expect(res.artifactUrl).toBeNull();
    expect(res.error).toBe('provider rejected the prompt');
  });

  it('POLL is tenant-scoped: a job from another org is 404', async () => {
    const { ctrl } = makePoll({
      id: 'job-x',
      status: 'completed',
      artifactUrl: 'https://cdn/out.mp4',
      provider: 'mock-video',
      error: null,
      organizationId: 'org-OTHER',
    });
    await expect(ctrl.getGenerateVideoJob(org, 'job-x')).rejects.toThrow();
  });

  it('POLL returns the recorded orientation decision', async () => {
    const { ctrl } = makePoll({
      id: 'job-123',
      status: 'completed',
      artifactUrl: 'https://cdn/out.mp4',
      provider: 'mock-video',
      error: null,
      organizationId: 'org-1',
      inputJson: JSON.stringify({
        orientation: 'vertical',
        orientationApplied: false,
      }),
    });
    const res = await ctrl.getGenerateVideoJob(org, 'job-123');
    expect(res.outputOrientationApplied).toBe(false);
  });

  it.each([
    ['prompt only', { prompt: 'Launch announcement' }],
    ['imageUrl', { prompt: 'Launch announcement', imageUrl: 'https://cdn/frame.png' }],
    ['videoUrl', { prompt: 'Launch announcement', videoUrl: 'https://cdn/source.mp4' }],
  ])(
    'rejects an unsupported type with a 400 before invoking any provider (%s)',
    async (_label, customParams) => {
      const { ctrl, aiDefaults } = make();
      await expect(
        ctrl.generateVideo(org, user, {
          type: 'text-to-vidoe',
          output: 'vertical',
          customParams,
        } as any),
      ).rejects.toThrow(expect.objectContaining({ status: 400 }));

      expect(aiDefaults.textToVideoResult).not.toHaveBeenCalled();
      expect(aiDefaults.imageToVideoResult).not.toHaveBeenCalled();
      expect(aiDefaults.videoToVideoResult).not.toHaveBeenCalled();
    },
  );

  it('maps DefaultNotConfiguredError to a 409 conflict', async () => {
    const { ctrl, aiDefaults } = make();
    aiDefaults.textToVideoResult.mockRejectedValueOnce(
      new DefaultNotConfiguredError('text-to-video'),
    );
    await expect(
      ctrl.generateVideo(org, user, { type: 'text-to-video', output: 'vertical' }),
    ).rejects.toThrow(
      expect.objectContaining({
        status: 409,
        response: { error: expect.any(String), category: 'text-to-video' },
      }),
    );
  });
});

describe('PublicIntegrationsController.video/function — loadVoices compat', () => {
  const org = { id: 'org-1' } as any;

  const make = () => {
    const aiMediaService = {
      listVoices: vi.fn().mockResolvedValue([
        { id: 'voice-1', label: 'Voice One', previewUrl: 'https://cdn/p1.mp3' },
        { id: 'voice-2', label: 'Voice Two', previewUrl: 'https://cdn/p2.mp3' },
      ]),
    };
    const ctrl = new (PublicIntegrationsController as any)(
      {}, {}, {}, {}, {}, {}, {}, {}, aiMediaService
    );
    return { ctrl, aiMediaService };
  };

  it('returns exactly { voices: [{ id, name, preview_url }] }', async () => {
    const { ctrl, aiMediaService } = make();
    const res = await ctrl.videoFunction(org, {
      identifier: 'elevenlabs',
      functionName: 'loadVoices',
    });
    expect(aiMediaService.listVoices).toHaveBeenCalledWith('org-1', {
      provider: 'elevenlabs',
    });
    expect(res).toEqual({
      voices: [
        { id: 'voice-1', name: 'Voice One', preview_url: 'https://cdn/p1.mp3' },
        { id: 'voice-2', name: 'Voice Two', preview_url: 'https://cdn/p2.mp3' },
      ],
    });
  });

  it('maps an unavailable voice capability to a client configuration error', async () => {
    const { ctrl, aiMediaService } = make();
    aiMediaService.listVoices.mockRejectedValueOnce(
      new CapabilityNotAvailable('Voice list is not available', 'tts')
    );

    await expect(
      ctrl.videoFunction(org, { identifier: 'elevenlabs', functionName: 'loadVoices' })
    ).rejects.toMatchObject({ status: 409 });
  });

  it('rejects any function other than loadVoices', async () => {
    const { ctrl } = make();
    await expect(
      ctrl.videoFunction(org, { identifier: 'x', functionName: 'other' }),
    ).rejects.toThrow(expect.objectContaining({ status: 400 }));
  });
});


describe('PublicIntegrationsController.getIntegrationUrl — explicit version required', () => {
  const org = { id: 'org-1' } as any;

  const make = (unchecked: any = undefined) => {
    const integrationManager = {
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      getAllowedSocialsIntegrations: vi.fn().mockReturnValue(['x']),
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(unchecked),
    };
    const ctrl = new (PublicIntegrationsController as any)(
      {}, {}, {}, {}, integrationManager, {}, {}, {}, {}, {}, {}
    );
    return { ctrl, integrationManager };
  };

  it('rejects a bare provider id with 404 (no latest-active resolution)', async () => {
    const { ctrl, integrationManager } = make();
    await expect(
      ctrl.getIntegrationUrl('x', '', org, undefined),
    ).rejects.toThrow(expect.objectContaining({ status: 404 }));
    // Never falls back to resolving an unversioned provider.
    expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
  });

  it('rejects an unknown provider with 400', async () => {
    const { ctrl } = make();
    await expect(
      ctrl.getIntegrationUrl('nope@v1', '', org, undefined),
    ).rejects.toThrow(expect.objectContaining({ status: 400 }));
  });

  it('rejects an unknown qualified version with 404', async () => {
    const { ctrl, integrationManager } = make(undefined);
    await expect(
      ctrl.getIntegrationUrl('x@v9', '', org, undefined),
    ).rejects.toThrow(expect.objectContaining({ status: 404 }));
    expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledWith(
      'x',
      'v9',
    );
  });

  it('pins the ?version= query param when the path id is bare', async () => {
    const provider = {
      externalUrl: false,
      generateAuthUrl: vi.fn().mockRejectedValue(new Error('stop-before-redis')),
    };
    const { ctrl, integrationManager } = make(provider);
    // generateAuthUrl throwing proves the pinned provider was used; the version
    // came from the query param.
    await expect(
      ctrl.getIntegrationUrl('x', '', org, 'v2'),
    ).rejects.toThrow(expect.objectContaining({ status: 500 }));
    expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledWith(
      'x',
      'v2',
    );
  });
});

describe('PublicIntegrationsController.integration-trigger channel egress', () => {
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerConfigId: 'cfg-1',
    providerIdentifier: 'x',
    internalId: 'internal-1',
    token: 'token-1',
  } as any;
  const dispatcher = { id: 'vpn-dispatcher-1' };

  const build = (vpn: boolean) => {
    const providerSeen: unknown[] = [];
    const refreshSeen: unknown[] = [];
    let shouldRefresh = true;
    const provider = {
      identifier: 'x',
      refreshWait: false,
      search: vi.fn(async () => {
        providerSeen.push(getVpnDispatcher());
        if (shouldRefresh) {
          shouldRefresh = false;
          throw new RefreshToken('x', '{}', '');
        }
        return { ok: true };
      }),
    };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
      disconnectChannel: vi.fn(),
    };
    const integrationManager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
      getAllTools: vi.fn().mockReturnValue({
        x: [{ methodName: 'search' }],
      }),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
    };
    const refresh = vi.fn(async () => {
      refreshSeen.push(getVpnDispatcher());
      return { accessToken: 'fresh-token' };
    });
    const egress = new ChannelEgressService(
      {
        getVpnSelectionForIntegration: vi.fn().mockResolvedValue(
          vpn
            ? {
                identifier: 'custom-proxy',
                regionId: 'region-1',
                vpnVersion: 'v1',
              }
            : null
        ),
      } as any,
      {
        resolveProxyForChannel: vi
          .fn()
          .mockResolvedValue({ region: { id: 'region-1' } }),
      } as any,
      { get: vi.fn().mockReturnValue(dispatcher) } as any
    );
    const controller = new (PublicIntegrationsController as any)(
      integrationService,
      {},
      {},
      {},
      integrationManager,
      { refresh },
      {},
      {},
      {},
      {},
      egress
    );

    return { controller, providerSeen, refreshSeen };
  };

  it.each([true, false])(
    'runs the public provider tool and token refresh with VPN=%s',
    async (vpn) => {
      const { controller, providerSeen, refreshSeen } = build(vpn);

      await expect(
        controller.triggerIntegrationTool({ id: 'org-1' }, 'int-1', {
          methodName: 'search',
          data: { q: 'hello' },
        })
      ).resolves.toEqual({ output: { ok: true } });

      const expected = vpn ? dispatcher : undefined;
      expect(providerSeen).toEqual([expected, expected]);
      expect(refreshSeen).toEqual([expected]);
      expect(getVpnDispatcher()).toBeUndefined();
    }
  );
});
