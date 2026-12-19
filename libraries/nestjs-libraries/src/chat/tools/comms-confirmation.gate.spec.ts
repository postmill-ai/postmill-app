import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RequestContext } from '@mastra/core/di';
import {
  COMMS_APPROVAL_MAX_CHARS,
  CommsConfirmationGate,
} from './comms-confirmation.gate';
import { requireToolPermission } from './tool.helpers';
import { IntegrationSchedulePostTool } from './integration.schedule.post';
import { ToolFirewallService } from '@postmill-ai/nestjs-libraries/ai/governance/tool-firewall.service';

const makeRedis = () => {
  const store = new Map<string, string>();
  return {
    store,
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
      return 'OK';
    }),
    setIfAbsent: vi.fn(async (k: string, v: string) => {
      if (store.has(k)) return false;
      store.set(k, v);
      return true;
    }),
    del: vi.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
    compareAndDelete: vi.fn(async (k: string, expected: string) => {
      if (store.get(k) !== expected) return false;
      return store.delete(k);
    }),
  };
};

const FULL_PERMISSIONS = [
  'posts:create', 'posts:read', 'posts:update', 'posts:delete', 'posts:manage',
  'media:create', 'media:read', 'media:update', 'media:delete', 'media:manage',
  'channels:read', 'channels:update', 'channels:manage',
  'analytics:read', 'comments:read', 'comments:create', 'brands:read', 'brands:update',
];

function withTestPermissions(raw: unknown) {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (parsed && (parsed.mode === 'comms' || parsed.mode === 'user')) {
    return { permissions: FULL_PERMISSIONS, ...parsed };
  }
  return raw;
}

const ctx = (over: Record<string, unknown> = {}) => {
  const rc = new RequestContext<any>();
  const values: Record<string, unknown> = {
    organization: JSON.stringify({ id: 'org-1' }),
    user: JSON.stringify({ id: 'user-1' }),
    ui: 'false',
    access: JSON.stringify({ mode: 'comms' }),
    thread: 'comms:link-1:D1',
    linkId: 'link-1',
    ...over,
  };
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) continue;
    rc.set(k, k === 'access' ? JSON.stringify(withTestPermissions(v)) : (v as any));
  }
  return { requestContext: rc };
};

const outwardTool = () => ({
  id: 'schedulePostTool',
  mcp: { annotations: { readOnlyHint: false } },
  execute: vi.fn(async (input: any) => ({ output: ['post-1'], echoed: input })),
});

function makeScheduleTool(checkOutput: (content: string) => Promise<string>) {
  const postsService = {
    validatePosts: vi.fn().mockResolvedValue([
      { name: 'Int One', emptyContent: false, valid: true, errors: true, tooLong: false },
    ]),
    createPost: vi.fn().mockResolvedValue([{ postId: 'post-1', integration: 'int-1' }]),
    enforcePostsBudget: vi.fn().mockResolvedValue(undefined),
  };
  const integrationService = {
    getIntegrationById: vi.fn().mockResolvedValue({
      id: 'int-1',
      name: 'Int One',
      providerIdentifier: 'x',
      disabled: false,
      refreshNeeded: false,
    }),
  };
  const guardrailService = { checkOutput: vi.fn(checkOutput) };
  const rawTool = new IntegrationSchedulePostTool(
    postsService as any,
    integrationService as any,
    guardrailService as any,
  ).run();
  const tool = new ToolFirewallService().wrap(
    'integrationSchedulePostTool',
    rawTool,
  );
  return { tool, postsService, guardrailService };
}

const scheduleInput = (content: string) => ({
  socialPost: [
    {
      integrationId: 'int-1',
      isPremium: false,
      date: '2026-09-15T10:00:00Z',
      shortLink: false,
      type: 'schedule',
      postsAndComments: [{ content, attachments: [] }],
      settings: [],
    },
  ],
});

describe('CommsConfirmationGate', () => {
  let redis: ReturnType<typeof makeRedis>;
  let gate: CommsConfirmationGate;

  beforeEach(() => {
    redis = makeRedis();
    gate = new CommsConfirmationGate(redis as any);
  });

  it('returns read-only tools untouched (same reference)', () => {
    const tool = { id: 'integrationList', mcp: { annotations: { readOnlyHint: true } }, execute: vi.fn() };
    expect(gate.wrap('integrationList', tool)).toBe(tool);
  });

  it('denies a comms call the linked user may not perform, before parking', async () => {
    const tool = { id: 'deletePost', mcp: { annotations: { readOnlyHint: false } }, execute: vi.fn() };
    const wrapped = gate.wrap('deletePost', tool);
    await expect(
      wrapped.execute(
        { group: 'g1' },
        ctx({
          access: JSON.stringify({ mode: 'comms', permissions: ['posts:read'] }),
        }),
      ),
    ).rejects.toThrow('Access denied: posts:delete permission required');
    expect(tool.execute).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it.each([
    ['mcp', { mode: 'mcp', scopes: ['mcp:posts:write'] }, 'false'],
    ['headless', { mode: 'headless' }, 'false'],
  ])('%s mode passes straight through to the tool', async (_m, access, ui) => {
    const tool = outwardTool();
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const input = { socialPost: [] };
    const result = await wrapped.execute(input, ctx({ access: JSON.stringify(access), ui }));
    expect(tool.execute).toHaveBeenCalledWith(input, expect.anything());
    expect(result).toMatchObject({ output: ['post-1'] });
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('user mode without the UI flag passes straight through', async () => {
    const tool = outwardTool();
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const input = { socialPost: [] };
    const result = await wrapped.execute(
      input,
      ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'false' }),
    );
    expect(tool.execute).toHaveBeenCalledWith(input, expect.anything());
    expect(result).toMatchObject({ output: ['post-1'] });
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('parks a previously unlisted write tool in a user UI session (fail closed)', async () => {
    const tool = { id: 'generateImageTool', mcp: { annotations: { readOnlyHint: false } }, execute: vi.fn(async () => ({ ok: true })) };
    const wrapped = gate.wrap('generateImageTool', tool);
    const result = await wrapped.execute(
      { prompt: 'a cat' },
      ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
    );
    expect(tool.execute).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      needsConfirmation: true,
      confirmationId: expect.stringMatching(/^[0-9a-f]{12}$/),
      summary: expect.stringContaining('Generate an image'),
      draft: { toolId: 'generateImageTool', args: { prompt: 'a cat' } },
    });
    expect(redis.set).toHaveBeenCalledWith(
      `ui:pending:${result.confirmationId}`,
      expect.any(String),
      900,
    );
  });

  it('refuses a new, unlisted non-read-only tool in a user UI session (fail closed)', async () => {
    const tool = {
      id: 'brandNewWriteTool',
      mcp: { annotations: { readOnlyHint: false } },
      execute: vi.fn(async () => ({ ok: true })),
    };
    const wrapped = gate.wrap('brandNewWriteTool', tool);
    await expect(
      wrapped.execute(
        { thing: 'new' },
        ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
      ),
    ).rejects.toThrow(/no permission policy registered/);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('denies a UI call the member may not perform, before parking', async () => {
    const tool = {
      id: 'deletePost',
      mcp: { annotations: { readOnlyHint: false } },
      execute: vi.fn(async () => ({ ok: true })),
    };
    const wrapped = gate.wrap('deletePost', tool);
    await expect(
      wrapped.execute(
        { group: 'g1' },
        ctx({
          access: JSON.stringify({ mode: 'user', permissions: ['posts:create'] }),
          ui: 'true',
        }),
      ),
    ).rejects.toThrow('Access denied: posts:delete permission required');
    expect(tool.execute).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('runs an approved UI action with the approver permissions and refuses it without them', async () => {
    const tool = {
      id: 'deletePost',
      mcp: { annotations: { readOnlyHint: false } },
      execute: vi.fn(async (input: any, context: any) => {
        requireToolPermission(context, 'deletePost', input);
        return { ok: true };
      }),
    };
    const wrapped = gate.wrap('deletePost', tool);
    const parked = await wrapped.execute(
      { group: 'g1' },
      ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
    );
    const pending = await gate.consumeUiPending(
      parked.confirmationId,
      'org-1',
      'user-1',
    );
    expect(pending).not.toBeNull();

    const withPermission = ctx({
      access: JSON.stringify({
        mode: 'user',
        confirmed: parked.confirmationId,
        permissions: ['posts:delete'],
      }),
      ui: 'false',
    }).requestContext;
    await expect(gate.executeConfirmed(pending!, withPermission)).resolves.toEqual({
      ok: true,
    });

    const withoutPermission = ctx({
      access: JSON.stringify({
        mode: 'user',
        confirmed: parked.confirmationId,
        permissions: ['posts:create'],
      }),
      ui: 'false',
    }).requestContext;
    await expect(
      gate.executeConfirmed(pending!, withoutPermission),
    ).rejects.toThrow('Access denied: posts:delete permission required');
  });

  it('leaves commentReply to its own typed UI draft', async () => {
    const draft = {
      needsConfirmation: true,
      draft: { action: 'replyToPost', postId: 'p1', message: 'hi' },
    };
    const tool = {
      id: 'commentReply',
      mcp: { annotations: { readOnlyHint: false } },
      execute: vi.fn(async () => draft),
    };
    const wrapped = gate.wrap('commentReply', tool);
    const result = await wrapped.execute(
      { postId: 'p1', message: 'hi' },
      ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
    );
    expect(tool.execute).toHaveBeenCalledTimes(1);
    expect(result).toEqual(draft);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('includes the full post body in a UI parked summary (no 140-char cut)', async () => {
    const tail = 'TAIL-OF-THE-LONG-POST';
    const content = `<p>${'x'.repeat(200)} ${tail}</p>`;
    const wrapped = gate.wrap('integrationSchedulePostTool', outwardTool());
    const result = await wrapped.execute(
      {
        socialPost: [
          {
            integrationId: 'int-1',
            date: '2026-09-15T10:00:00Z',
            type: 'schedule',
            postsAndComments: [{ content, attachments: [] }],
          },
        ],
      },
      ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
    );
    expect(result.summary).toContain(tail);
    expect(result.summary).not.toContain('…');
  });

  it('parks an outward UI call: non-executing draft, confirmation id, Redis record', async () => {
    const tool = outwardTool();
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const input = {
      socialPost: [
        { integrationId: 'int-1', date: '2026-09-15T10:00:00Z', type: 'schedule', postsAndComments: [{ content: '<p>hi</p>', attachments: [] }] },
      ],
    };
    const result = await wrapped.execute(
      input,
      ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
    );
    expect(tool.execute).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      needsConfirmation: true,
      confirmationId: expect.stringMatching(/^[0-9a-f]{12}$/),
      summary: expect.stringContaining('Schedule on channel int-1'),
      draft: { toolId: 'schedulePostTool', args: input },
      instructions: expect.stringContaining('waiting for the user to approve'),
    });
    const key = `ui:pending:${result.confirmationId}`;
    expect(redis.set).toHaveBeenCalledWith(key, expect.any(String), 900);
    const stored = JSON.parse(redis.store.get(key)!);
    expect(stored).toMatchObject({
      confirmationId: result.confirmationId,
      toolId: 'schedulePostTool',
      args: input,
      orgId: 'org-1',
      userId: 'user-1',
      summary: result.summary,
    });
  });

  it('refuses to consume a UI parked action for another org or user', async () => {
    const wrapped = gate.wrap('integrationSchedulePostTool', outwardTool());
    const parked = await wrapped.execute(
      { socialPost: [] },
      ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
    );
    expect(
      await gate.consumeUiPending(parked.confirmationId, 'org-2', 'user-1'),
    ).toBeNull();
    expect(
      await gate.consumeUiPending(parked.confirmationId, 'org-1', 'user-2'),
    ).toBeNull();
    // The record is still there for its real owner.
    expect(await gate.getUiPending(parked.confirmationId)).not.toBeNull();
  });

  it('consumes a UI parked action once and re-runs it through the wrapped chain', async () => {
    const tool = outwardTool();
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const parked = await wrapped.execute(
      { socialPost: [{ integrationId: 'a' }] },
      ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
    );

    const pending = await gate.consumeUiPending(
      parked.confirmationId,
      'org-1',
      'user-1',
    );
    expect(pending?.toolId).toBe('schedulePostTool');
    // Second consume (e.g. a double click) is refused.
    expect(
      await gate.consumeUiPending(parked.confirmationId, 'org-1', 'user-1'),
    ).toBeNull();

    const rc = ctx({
      access: JSON.stringify({ mode: 'user', confirmed: parked.confirmationId }),
      ui: 'false',
    }).requestContext;
    const result = await gate.executeConfirmed(pending!, rc);
    expect(tool.execute).toHaveBeenCalledWith(
      { socialPost: [{ integrationId: 'a' }] },
      { requestContext: rc, confirmedAction: pending },
    );
    expect(result).toMatchObject({ output: ['post-1'] });
  });

  it('claims a UI parked action into an executing outcome and replays it instead of 404ing', async () => {
    const tool = outwardTool();
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const parked = await wrapped.execute(
      { socialPost: [{ integrationId: 'a' }] },
      ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
    );

    const claim = await gate.claimUiPending(
      parked.confirmationId,
      'org-1',
      'user-1',
      'idem-key-1',
    );
    expect(claim.state).toBe('new');
    await expect(gate.getUiPending(parked.confirmationId)).resolves.toBeNull();
    const executing = JSON.parse(
      redis.store.get(`ui:confirmation:${parked.confirmationId}`)!,
    );
    expect(executing).toMatchObject({
      confirmationId: parked.confirmationId,
      orgId: 'org-1',
      userId: 'user-1',
      toolId: 'schedulePostTool',
      status: 'executing',
      idempotencyKey: 'idem-key-1',
    });

    // A second click while the first approval runs sees in-progress, not 404.
    const concurrent = await gate.claimUiPending(
      parked.confirmationId,
      'org-1',
      'user-1',
      'idem-key-1',
    );
    expect(concurrent).toEqual({ state: 'executing' });
    expect(
      await gate.claimUiPending(parked.confirmationId, 'org-2', 'user-1', 'idem-key-1'),
    ).toEqual({ state: 'missing' });

    const pending = (claim as any).pending;
    const result = { designId: 'design-1', fileId: 'file-1' };
    await gate.completeUiPending(pending, result, 'idem-key-1');

    // A retry after an ambiguous lost response replays the original result.
    expect(
      await gate.claimUiPending(
        parked.confirmationId,
        'org-1',
        'user-1',
        'idem-key-1',
      ),
    ).toEqual({ state: 'completed', result });
    expect(
      await gate.claimUiPending(
        parked.confirmationId,
        'org-2',
        'user-1',
        'idem-key-1',
      ),
    ).toEqual({ state: 'missing' });
    // A different key cannot replay someone else's operation result.
    expect(
      await gate.claimUiPending(
        parked.confirmationId,
        'org-1',
        'user-1',
        'idem-key-2',
      ),
    ).toEqual({ state: 'conflict' });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it('persists a failed UI outcome and replays the same error on retry', async () => {
    const wrapped = gate.wrap('integrationSchedulePostTool', outwardTool());
    const parked = await wrapped.execute(
      { socialPost: [{ integrationId: 'a' }] },
      ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
    );
    const claim = await gate.claimUiPending(
      parked.confirmationId,
      'org-1',
      'user-1',
    );
    expect(claim.state).toBe('new');
    await gate.failUiPending(
      (claim as any).pending,
      { statusCode: 400, message: 'Monthly post limit reached' },
    );
    expect(
      await gate.claimUiPending(parked.confirmationId, 'org-1', 'user-1'),
    ).toEqual({
      state: 'failed',
      error: { statusCode: 400, message: 'Monthly post limit reached' },
    });
  });

  it('allows only one concurrent consume to win using the actual in-process Redis fallback', async () => {
    const savedRedisUrl = process.env.REDIS_URL;
    delete process.env.REDIS_URL;
    try {
      vi.resetModules();
      const { RedisService } = await import(
        '@postmill-ai/nestjs-libraries/redis/redis.service'
      );
      const fallbackRedis = new RedisService();
      const fallbackGate = new CommsConfirmationGate(fallbackRedis);

      // The fallback's DEL must report whether it actually removed a key.
      await fallbackRedis.set('mock:del-check', 'value');
      expect(await fallbackRedis.del('mock:del-check')).toBe(1);
      expect(await fallbackRedis.del('mock:del-check')).toBe(0);

      const tool = outwardTool();
      const wrapped = fallbackGate.wrap('integrationSchedulePostTool', tool);
      const parked = await wrapped.execute(
        { socialPost: [{ integrationId: 'a' }] },
        ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
      );

      const results = await Promise.all([
        fallbackGate.consumeUiPending(parked.confirmationId, 'org-1', 'user-1'),
        fallbackGate.consumeUiPending(parked.confirmationId, 'org-1', 'user-1'),
      ]);
      const consumed = results.filter((action) => action !== null);
      expect(consumed).toHaveLength(1);
      expect(results.filter((action) => action === null)).toHaveLength(1);

      const rc = ctx({
        access: JSON.stringify({ mode: 'user', confirmed: parked.confirmationId }),
        ui: 'false',
      }).requestContext;
      await Promise.all(
        consumed.map((action) => fallbackGate.executeConfirmed(action!, rc)),
      );
      expect(tool.execute).toHaveBeenCalledTimes(1);
    } finally {
      if (savedRedisUrl === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = savedRedisUrl;
      vi.resetModules();
    }
  });

  it('refuses a comms call without a thread and does not execute', async () => {
    const tool = outwardTool();
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const result = await wrapped.execute({}, ctx({ thread: undefined }));
    expect(result).toEqual({ error: 'Confirmation gate: no thread in context' });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it('parks an outward comms call: needsConfirmation shape, Redis record, tool not executed', async () => {
    const tool = outwardTool();
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const input = {
      socialPost: [
        { integrationId: 'int-1', date: '2026-09-15T10:00:00Z', type: 'schedule', postsAndComments: [{ content: '<p>hi</p>', attachments: [] }] },
      ],
    };
    const result = await wrapped.execute(input, ctx());
    expect(tool.execute).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      needsConfirmation: true,
      confirmationId: expect.stringMatching(/^[0-9a-f]{12}$/),
      summary: expect.stringContaining('Schedule on channel int-1'),
      instructions: expect.stringContaining('Reply YES to confirm or NO to cancel'),
    });
    expect(redis.set).toHaveBeenCalledWith('comms:pending:comms:link-1:D1', expect.any(String), 900);
    const stored = JSON.parse(redis.store.get('comms:pending:comms:link-1:D1')!);
    expect(stored).toMatchObject({
      confirmationId: result.confirmationId,
      toolId: 'schedulePostTool',
      args: input,
      orgId: 'org-1',
      userId: 'user-1',
      linkId: 'link-1',
      threadId: 'comms:link-1:D1',
      summary: result.summary,
    });
    expect(stored.expiresAt - stored.createdAt).toBe(900_000);
  });

  it('shows a 500-character comms post in full before YES (no 140-char cut)', async () => {
    const body = `${'a'.repeat(496)}TAIL`;
    expect(body).toHaveLength(500);
    const wrapped = gate.wrap('integrationSchedulePostTool', outwardTool());
    const result = await wrapped.execute(
      {
        socialPost: [
          {
            integrationId: 'int-1',
            date: '2026-09-15T10:00:00Z',
            type: 'schedule',
            postsAndComments: [{ content: `<p>${body}</p>`, attachments: [] }],
          },
        ],
      },
      ctx(),
    );
    expect(result.summary).toContain(body);
    expect(result.summary).not.toContain('…');
  });

  it('refuses a comms action whose full summary exceeds the chat ceiling and points to the web app', async () => {
    const tool = outwardTool();
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const result = await wrapped.execute(
      {
        socialPost: [
          {
            integrationId: 'int-1',
            date: '2026-09-15T10:00:00Z',
            type: 'schedule',
            postsAndComments: [
              { content: 'x'.repeat(COMMS_APPROVAL_MAX_CHARS + 1), attachments: [] },
            ],
          },
        ],
      },
      ctx(),
    );
    expect(tool.execute).not.toHaveBeenCalled();
    expect(result.needsConfirmation).toBeUndefined();
    expect(result.error).toContain('Postmill web app');
    expect(result.error).toContain('Nothing was parked or executed');
    expect(redis.set).not.toHaveBeenCalled();
    // A stale approval from an earlier call must not survive the refused one.
    expect(redis.del).toHaveBeenCalledWith('comms:pending:comms:link-1:D1');
  });

  it('keeps the same id for a retried identical call and replaces it for different args', async () => {
    const wrapped = gate.wrap('integrationSchedulePostTool', outwardTool());
    const a = await wrapped.execute({ socialPost: [{ integrationId: 'a' }] }, ctx());
    const again = await wrapped.execute({ socialPost: [{ integrationId: 'a' }] }, ctx());
    expect(again.confirmationId).toBe(a.confirmationId);
    const b = await wrapped.execute({ socialPost: [{ integrationId: 'b' }] }, ctx());
    expect(b.confirmationId).not.toBe(a.confirmationId);
    expect(JSON.parse(redis.store.get('comms:pending:comms:link-1:D1')!).confirmationId).toBe(b.confirmationId);
  });

  it('runs the tool when the confirmed id matches the action carried in the call context', async () => {
    const tool = outwardTool();
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const input = { socialPost: [{ integrationId: 'a' }] };
    const parked = await wrapped.execute(input, ctx());
    const pending = await gate.getPending('comms:link-1:D1');
    // The inbound path clears Redis BEFORE executing; the confirmed run must
    // not depend on the record still being there.
    await gate.clearPending('comms:link-1:D1');
    const result = await wrapped.execute(input, {
      ...ctx({ access: JSON.stringify({ mode: 'comms', confirmed: parked.confirmationId }) }),
      confirmedAction: pending,
    });
    expect(tool.execute).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ output: ['post-1'] });
  });

  it('a confirmed access id alone (no action in context) never executes', async () => {
    const tool = outwardTool();
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const input = { socialPost: [{ integrationId: 'a' }] };
    const parked = await wrapped.execute(input, ctx());
    const result = await wrapped.execute(
      input,
      ctx({ access: JSON.stringify({ mode: 'comms', confirmed: parked.confirmationId }) }),
    );
    expect(tool.execute).not.toHaveBeenCalled();
    expect(result.needsConfirmation).toBe(true);
  });

  it.each([
    ['wrong id', { confirmed: 'deadbeefcafe' }],
    ['no id', {}],
  ])('re-parks instead of executing on %s', async (_l, extra) => {
    const tool = outwardTool();
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    await wrapped.execute({ socialPost: [{ integrationId: 'a' }] }, ctx());
    const result = await wrapped.execute(
      { socialPost: [{ integrationId: 'a' }] },
      ctx({ access: JSON.stringify({ mode: 'comms', ...extra }) }),
    );
    expect(tool.execute).not.toHaveBeenCalled();
    expect(result.needsConfirmation).toBe(true);
  });

  it('does not let a confirmation for one tool run another', async () => {
    const schedule = outwardTool();
    const del = { id: 'deletePost', mcp: { annotations: { readOnlyHint: false } }, execute: vi.fn() };
    const wrappedSchedule = gate.wrap('integrationSchedulePostTool', schedule);
    const wrappedDelete = gate.wrap('deletePost', del);
    const parked = await wrappedSchedule.execute({ socialPost: [] }, ctx());
    const pending = await gate.getPending('comms:link-1:D1');
    const result = await wrappedDelete.execute(
      { group: 'g' },
      { ...ctx({ access: JSON.stringify({ mode: 'comms', confirmed: parked.confirmationId }) }), confirmedAction: pending },
    );
    expect(del.execute).not.toHaveBeenCalled();
    expect(result.needsConfirmation).toBe(true);
  });

  it('treats an expired record as absent and deletes it', async () => {
    redis.store.set(
      'comms:pending:comms:link-1:D1',
      JSON.stringify({ confirmationId: 'old', toolId: 'schedulePostTool', args: {}, expiresAt: Date.now() - 1 }),
    );
    expect(await gate.getPending('comms:link-1:D1')).toBeNull();
    expect(redis.del).toHaveBeenCalledWith('comms:pending:comms:link-1:D1');
  });

  it('executeConfirmed re-invokes the registered wrapped execute with the parked args', async () => {
    const tool = outwardTool();
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const parked = await wrapped.execute({ socialPost: [{ integrationId: 'a' }] }, ctx());
    const pending = await gate.getPending('comms:link-1:D1');
    const rc = ctx({ access: JSON.stringify({ mode: 'comms', confirmed: parked.confirmationId }) }).requestContext;
    await gate.clearPending('comms:link-1:D1'); // as the inbound path does
    const result = await gate.executeConfirmed(pending!, rc);
    expect(tool.execute).toHaveBeenCalledWith(
      { socialPost: [{ integrationId: 'a' }] },
      { requestContext: rc, confirmedAction: pending },
    );
    expect(result).toMatchObject({ output: ['post-1'] });
  });

  it('executeConfirmed throws for a tool that was never registered', async () => {
    await expect(
      gate.executeConfirmed({ toolId: 'ghost', args: {} } as any, new RequestContext()),
    ).rejects.toThrow("Confirmation gate: tool 'ghost' not registered");
  });

  it('summarizes, stores, approves, and publishes the exact guardrailed schedule text', async () => {
    const checkOutput = vi.fn(async (content: string) =>
      content.replace('RAW', 'APPROVED'),
    );
    const { tool, postsService, guardrailService } = makeScheduleTool(checkOutput);
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const input = scheduleInput('<p>RAW post body</p>');
    const parked = await wrapped.execute(
      input,
      ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
    );

    expect(postsService.createPost).not.toHaveBeenCalled();
    expect(guardrailService.checkOutput).toHaveBeenCalledTimes(1);
    expect(parked.summary).toContain('APPROVED post body');
    expect(parked.summary).not.toContain('RAW');
    const key = `ui:pending:${parked.confirmationId}`;
    const stored = JSON.parse(redis.store.get(key)!);
    expect(stored.summary).toBe(parked.summary);
    expect(stored.approvalPrepared).toBe(true);
    expect(stored.args.socialPost[0].postsAndComments[0].content).toBe(
      '<p>APPROVED post body</p>',
    );

    const pending = await gate.consumeUiPending(parked.confirmationId, 'org-1', 'user-1');
    const rc = ctx({
      access: JSON.stringify({ mode: 'user', confirmed: parked.confirmationId }),
      ui: 'false',
    }).requestContext;
    const result = await gate.executeConfirmed(pending!, rc);

    expect(result).toMatchObject({ output: [{ postId: 'post-1', integration: 'int-1' }] });
    // The approved text is already transformed — confirmation must not apply a
    // second non-idempotent guardrail pass.
    expect(guardrailService.checkOutput).toHaveBeenCalledTimes(1);
    expect(postsService.createPost).toHaveBeenCalledTimes(1);
    const created = postsService.createPost.mock.calls[0][1];
    expect(created.posts[0].value[0].content).toBe('<p>APPROVED post body</p>');
  });

  it('still guardrails a legacy parked schedule action that was not prepared before parking', async () => {
    const checkOutput = vi.fn(async (content: string) =>
      content.replace('RAW', 'APPROVED'),
    );
    const { tool, postsService, guardrailService } = makeScheduleTool(checkOutput);
    gate.wrap('integrationSchedulePostTool', tool);
    const pending = {
      confirmationId: 'abc123def456',
      toolId: 'schedulePostTool',
      args: scheduleInput('<p>RAW legacy body</p>'),
      orgId: 'org-1',
      userId: 'user-1',
      linkId: '',
      threadId: '',
      summary: 'old summary',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    };
    const rc = ctx({
      access: JSON.stringify({ mode: 'user', confirmed: pending.confirmationId }),
      ui: 'false',
    }).requestContext;

    await gate.executeConfirmed(pending, rc);

    expect(guardrailService.checkOutput).toHaveBeenCalledTimes(1);
    expect(postsService.createPost).toHaveBeenCalledTimes(1);
    const created = postsService.createPost.mock.calls[0][1];
    expect(created.posts[0].value[0].content).toBe('<p>APPROVED legacy body</p>');
  });

  it('prepares comms approval args before summarizing and storing the parked action', async () => {
    const prepareApprovalArgs = vi.fn(async (input: any) => ({
      args: {
        ...input,
        socialPost: [
          {
            ...input.socialPost[0],
            postsAndComments: [{ content: '<p>SAFE comms body</p>', attachments: [] }],
          },
        ],
      },
      approvalPrepared: true,
    }));
    const tool = { ...outwardTool(), prepareApprovalArgs };
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    const result = await wrapped.execute(scheduleInput('<p>RAW comms body</p>'), ctx());

    expect(prepareApprovalArgs).toHaveBeenCalledTimes(1);
    expect(result.summary).toContain('SAFE comms body');
    expect(result.summary).not.toContain('RAW comms body');
    const stored = JSON.parse(redis.store.get('comms:pending:comms:link-1:D1')!);
    expect(stored.approvalPrepared).toBe(true);
    expect(stored.args.socialPost[0].postsAndComments[0].content).toBe(
      '<p>SAFE comms body</p>',
    );
    expect(stored.summary).toBe(result.summary);
  });

  it('does not mark approvalPrepared when preparation returns unprepared args', async () => {
    const input = scheduleInput('<p>RAW comms body</p>');
    const prepareApprovalArgs = vi.fn(async () => ({
      args: input,
      approvalPrepared: false,
    }));
    const wrapped = gate.wrap('integrationSchedulePostTool', {
      ...outwardTool(),
      prepareApprovalArgs,
    });
    const result = await wrapped.execute(input, ctx());

    expect(result.summary).toContain('RAW comms body');
    const stored = JSON.parse(redis.store.get('comms:pending:comms:link-1:D1')!);
    expect(stored.approvalPrepared).toBe(false);
    expect(stored.args).toEqual(input);
  });

  it('clears an older parked comms action when a replacement preparation rejects', async () => {
    const first = gate.wrap('integrationSchedulePostTool', outwardTool());
    await first.execute(scheduleInput('<p>RAW first body</p>'), ctx());
    expect(await gate.getPending('comms:link-1:D1')).not.toBeNull();

    const blockedTool = {
      ...outwardTool(),
      id: 'commentReply',
      prepareApprovalArgs: vi.fn(async () => {
        throw new Error('Content blocked');
      }),
    };
    const blocked = gate.wrap('commentReply', blockedTool);
    await expect(
      blocked.execute({ postId: 'p1', message: 'blocked' }, ctx()),
    ).rejects.toThrow('Content blocked');

    expect(await gate.getPending('comms:link-1:D1')).toBeNull();
    expect(redis.store.has('comms:pending:comms:link-1:D1')).toBe(false);
  });

  it('does not park a call when approval preparation rejects it', async () => {
    const tool = {
      ...outwardTool(),
      prepareApprovalArgs: vi.fn(async () => {
        throw new Error('Content blocked');
      }),
    };
    const wrapped = gate.wrap('integrationSchedulePostTool', tool);
    await expect(
      wrapped.execute(
        scheduleInput('<p>blocked</p>'),
        ctx({ access: JSON.stringify({ mode: 'user' }), ui: 'true' }),
      ),
    ).rejects.toThrow('Content blocked');
    expect(tool.execute).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });
});
