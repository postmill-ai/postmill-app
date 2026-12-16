import { describe, it, expect, vi } from 'vitest';
import { SocialProviderKernelAdapter } from '../social-bridge';

// Minimal ProviderRuntimeContext — the bridge only reads `credentials`; the other
// ports are never touched, so stubs are sufficient.
function makeCtx(credentials: Record<string, string> = {}): any {
  return {
    credentials,
    encryption: {},
    fetch: vi.fn(),
    logger: {},
    telemetry: {},
  };
}

// A legacy SocialProvider stub. Only the always-present methods are supplied by
// default; optional capabilities are added via `overrides` to exercise the
// conditional-assignment branch.
function baseProvider(overrides: Record<string, any> = {}): any {
  return {
    identifier: 'demo',
    name: 'Demo',
    editor: 'normal',
    maxConcurrentJob: 1,
    isBetweenSteps: false,
    scopes: [],
    maxLength: () => 100,
    checkValidity: async () => true as const,
    authenticate: vi.fn(async () => ({ accessToken: 'a', id: '1', name: 'n', username: 'u' })),
    refreshToken: vi.fn(async () => ({ accessToken: 'a', id: '1', name: 'n', username: 'u' })),
    generateAuthUrl: vi.fn(async () => ({ url: '', codeVerifier: '', state: '' })),
    post: vi.fn(async () => []),
    ...overrides,
  };
}

describe('SocialProviderKernelAdapter (2.6)', () => {
  describe('optional capabilities are assigned conditionally', () => {
    it('leaves an unsupported optional capability undefined so presence-probing skips it', () => {
      const provider = baseProvider(); // no fetchComments / comment / analytics / …
      const adapter = new SocialProviderKernelAdapter(provider, makeCtx());

      expect(adapter.fetchComments).toBeUndefined();
      expect(adapter.comment).toBeUndefined();
      expect(adapter.analytics).toBeUndefined();
      expect(adapter.createComment).toBeUndefined();
      expect(adapter.replyToComment).toBeUndefined();
      expect(adapter.likeComment).toBeUndefined();
      expect(adapter.postAnalytics).toBeUndefined();
      expect(adapter.listPublishedPosts).toBeUndefined();
      expect(adapter.reConnect).toBeUndefined();
      expect(adapter.mention).toBeUndefined();
      expect(adapter.externalUrl).toBeUndefined();
    });

    it('exposes and delegates an optional capability the provider implements', async () => {
      const fetchComments = vi.fn(async () => ({ comments: [] }));
      const provider = baseProvider({ fetchComments });
      const adapter = new SocialProviderKernelAdapter(provider, makeCtx());

      expect(typeof adapter.fetchComments).toBe('function');
      await adapter.fetchComments!(
        'id',
        'tok',
        'post',
        undefined,
        {} as any,
        undefined,
        { channel: 'C_STORED' },
      );
      expect(fetchComments).toHaveBeenCalledWith(
        'id',
        'tok',
        'post',
        undefined,
        {},
        undefined,
        { channel: 'C_STORED' },
      );
    });

    it('forwards stored post settings to comment replies', async () => {
      const replyToComment = vi.fn(async () => ({ platformCommentId: 'reply-1' }));
      const provider = baseProvider({ replyToComment });
      const adapter = new SocialProviderKernelAdapter(provider, makeCtx());

      await adapter.replyToComment!(
        'id',
        'tok',
        'post',
        'parent',
        'Thanks!',
        {} as any,
        undefined,
        { channel: 'C_STORED' },
      );

      expect(replyToComment).toHaveBeenCalledWith(
        'id',
        'tok',
        'post',
        'parent',
        'Thanks!',
        {},
        undefined,
        { channel: 'C_STORED' },
        undefined,
      );
    });

    it('forwards the integration row and resolved credentials to changeNickname', async () => {
      const changeNickname = vi.fn(async () => ({ name: 'New Name' }));
      const provider = baseProvider({ changeNickname });
      const adapter = new SocialProviderKernelAdapter(provider, makeCtx());
      const integration = { id: 'int-1', organizationId: 'org-1' } as any;
      const clientInformation = {
        client_id: 'second-id',
        client_secret: 'second-secret',
        instanceUrl: '',
        token: 'second-bot-token',
      };

      const result = await adapter.changeNickname!(
        'guild-123',
        'tok',
        'New Name',
        integration,
        clientInformation
      );

      expect(result).toEqual({ name: 'New Name' });
      expect(changeNickname).toHaveBeenCalledWith(
        'guild-123',
        'tok',
        'New Name',
        integration,
        clientInformation
      );
    });

    it('forwards the integration row and resolved credentials to mention', async () => {
      const mention = vi.fn(async () => []);
      const provider = baseProvider({ mention });
      const adapter = new SocialProviderKernelAdapter(provider, makeCtx());
      const integration = { id: 'int-1', organizationId: 'org-1' } as any;
      const clientInformation = {
        client_id: 'second-id',
        client_secret: 'second-secret',
        instanceUrl: '',
        token: 'second-bot-token',
      };

      await adapter.mention!(
        'tok',
        { query: 'test' },
        'guild-123',
        integration,
        clientInformation
      );

      expect(mention).toHaveBeenCalledWith(
        'tok',
        { query: 'test' },
        'guild-123',
        integration,
        clientInformation
      );
    });

    it('delegates published-post listing with resolved credentials', async () => {
      const listPublishedPosts = vi.fn(async () => []);
      const provider = baseProvider({ listPublishedPosts });
      const adapter = new SocialProviderKernelAdapter(provider, makeCtx());
      const since = new Date('2026-01-01T00:00:00.000Z');
      const integration = { id: 'integration-1' };
      const clientInformation = {
        client_id: 'explicit-id',
        client_secret: 'explicit-secret',
        instanceUrl: '',
      };

      expect(typeof adapter.listPublishedPosts).toBe('function');
      await adapter.listPublishedPosts!(
        'account-1',
        'token',
        since,
        50,
        integration,
        clientInformation
      );
      expect(listPublishedPosts).toHaveBeenCalledWith(
        'account-1',
        'token',
        since,
        50,
        integration,
        clientInformation
      );
    });

    it('exposes and delegates a dedicated root-comment capability', async () => {
      const createComment = vi.fn(async () => ({
        platformCommentId: 'c1',
        author: { id: 'a', name: 'A' },
        content: 'hello',
        createdAt: new Date().toISOString(),
      }));
      const provider = baseProvider({ createComment });
      const adapter = new SocialProviderKernelAdapter(provider, makeCtx());

      expect(typeof adapter.createComment).toBe('function');
      await adapter.createComment!('id', 'tok', 'post', 'hello', {} as any);
      expect(createComment).toHaveBeenCalledWith(
        'id',
        'tok',
        'post',
        'hello',
        {} as any,
        undefined
      );
    });
  });

  describe('credential precedence (clientInformation wins over context)', () => {
    const explicit = {
      client_id: 'explicit-id',
      client_secret: 'explicit-secret',
      instanceUrl: '',
    };

    it('uses the explicit per-call clientInformation even when the context carries an empty creds object', async () => {
      // The RuntimeContextFactory default is `credentials: {}` — this must be
      // treated as absent, never discarding the resolved clientInformation.
      const provider = baseProvider();
      const adapter = new SocialProviderKernelAdapter(provider, makeCtx({}));

      await adapter.post('id', 'tok', [], {} as any, explicit as any);

      const passed = provider.post.mock.calls[0][4];
      expect(passed).toEqual(explicit);
    });

    it('uses the explicit clientInformation even when the context has real credentials', async () => {
      const provider = baseProvider();
      const adapter = new SocialProviderKernelAdapter(
        provider,
        makeCtx({ client_id: 'ctx-id', client_secret: 'ctx-secret' })
      );

      await adapter.authenticate({ code: 'c', codeVerifier: 'v' }, explicit as any);

      const passed = provider.authenticate.mock.calls[0][1];
      expect(passed).toEqual(explicit);
    });

    it('falls back to the context credentials when no explicit clientInformation is supplied', async () => {
      const provider = baseProvider();
      const adapter = new SocialProviderKernelAdapter(
        provider,
        makeCtx({ client_id: 'ctx-id', client_secret: 'ctx-secret' })
      );

      await adapter.generateAuthUrl();

      const passed = provider.generateAuthUrl.mock.calls[0][0];
      expect(passed).toMatchObject({
        client_id: 'ctx-id',
        client_secret: 'ctx-secret',
      });
    });

    it('passes undefined creds when both the explicit arg and the context are empty', async () => {
      const provider = baseProvider();
      const adapter = new SocialProviderKernelAdapter(provider, makeCtx({}));

      await adapter.generateAuthUrl();

      expect(provider.generateAuthUrl.mock.calls[0][0]).toBeUndefined();
    });
  });
});
