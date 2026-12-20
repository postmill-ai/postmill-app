import { describe, it, expect, vi } from 'vitest';
import {
  getAccess,
  requireWrite,
  requireRead,
  requireToolPermission,
  parseOrg,
  parseUser,
  guardOutbound,
} from './tool.helpers';

const makeContext = (access: unknown) => ({
  requestContext: {
    get: (key: string) => {
      if (key === 'access') {
        return typeof access === 'string' ? access : JSON.stringify(access);
      }
      return undefined;
    },
  },
});

const makeOrgUserContext = () => ({
  requestContext: {
    get: (key: string) => {
      if (key === 'organization') return JSON.stringify({ id: 'org-1', name: 'Acme' });
      if (key === 'user') return JSON.stringify({ id: 'user-1' });
      return undefined;
    },
  },
});

describe('tool.helpers', () => {
  describe('getAccess', () => {
    it('parses access from requestContext', () => {
      const ctx = makeContext({ mode: 'mcp', scopes: ['mcp:read'] });
      expect(getAccess(ctx)).toEqual({ mode: 'mcp', scopes: ['mcp:read'] });
    });

    it('returns null when access is missing', () => {
      expect(getAccess({ requestContext: { get: () => undefined } })).toBeNull();
    });

    it('returns null when access is invalid JSON', () => {
      const ctx = {
        requestContext: {
          get: () => 'not-json',
        },
      };
      expect(getAccess(ctx)).toBeNull();
    });
  });

  describe('requireRead / requireWrite', () => {
    it('allows a user holding the exact permission', () => {
      const ctx = makeContext({ mode: 'user', permissions: ['posts:read'] });
      expect(() => requireRead(ctx, 'posts')).not.toThrow();
    });

    it('denies a user missing the permission', () => {
      const ctx = makeContext({ mode: 'user', permissions: ['posts:create'] });
      expect(() => requireRead(ctx, 'analytics')).toThrow(
        'Access denied: analytics:read permission required',
      );
    });

    it('treats resource:manage as a wildcard', () => {
      const ctx = makeContext({ mode: 'user', permissions: ['posts:manage'] });
      expect(() => requireWrite(ctx, 'posts', 'delete')).not.toThrow();
    });

    it('fails closed when no effective permissions were resolved', () => {
      const ctx = makeContext({ mode: 'user' });
      expect(() => requireRead(ctx, 'posts')).toThrow(
        'no effective permissions resolved',
      );
    });

    it('allows super-admins without a resolved role', () => {
      const ctx = makeContext({ mode: 'user', superAdmin: true, permissions: [] });
      expect(() => requireWrite(ctx, 'posts', 'delete')).not.toThrow();
    });

    it('allows comms only when the linked user holds the permission', () => {
      const denied = makeContext({ mode: 'comms', permissions: ['posts:read'] });
      expect(() => requireWrite(denied, 'posts', 'delete')).toThrow(
        'Access denied: posts:delete permission required',
      );
      const allowed = makeContext({ mode: 'comms', permissions: ['posts:delete'] });
      expect(() => requireWrite(allowed, 'posts', 'delete')).not.toThrow();
    });

    it('allows mcp mode with the required scopes', () => {
      expect(() =>
        requireRead(makeContext({ mode: 'mcp', scopes: ['mcp:read'] }), 'analytics'),
      ).not.toThrow();
      expect(() =>
        requireWrite(
          makeContext({ mode: 'mcp', scopes: ['mcp:read', 'mcp:posts:write'] }),
          'posts',
          'delete',
        ),
      ).not.toThrow();
    });

    it('denies mcp mode without the required scope', () => {
      expect(() =>
        requireRead(makeContext({ mode: 'mcp', scopes: [] }), 'posts'),
      ).toThrow('mcp:read scope required');
      expect(() =>
        requireWrite(makeContext({ mode: 'mcp', scopes: ['mcp:read'] }), 'posts', 'delete'),
      ).toThrow('mcp:posts:write scope required');
    });

    it('allows headless reads and denies headless writes', () => {
      expect(() => requireRead(makeContext({ mode: 'headless' }), 'posts')).not.toThrow();
      expect(() => requireWrite(makeContext({ mode: 'headless' }), 'posts', 'delete')).toThrow(
        'headless runs are read-only',
      );
    });

    it('denies by default when access is missing', () => {
      expect(() => requireRead({ requestContext: { get: () => undefined } }, 'posts')).toThrow(
        'no access context',
      );
      expect(() =>
        requireWrite({ requestContext: { get: () => undefined } }, 'posts', 'delete'),
      ).toThrow('no access context');
    });

    it('denies unrecognized modes', () => {
      expect(() => requireRead(makeContext({ mode: 'unknown' }), 'posts')).toThrow(
        "unrecognized mode 'unknown'",
      );
      expect(() => requireWrite(makeContext({ mode: 'unknown' }), 'posts', 'delete')).toThrow(
        "unrecognized mode 'unknown'",
      );
    });
  });

  describe('requireToolPermission', () => {
    it('enforces the exact write action the REST route requires', () => {
      const createOnly = makeContext({
        mode: 'user',
        permissions: ['posts:create', 'posts:read', 'posts:update'],
      });
      expect(() => requireToolPermission(createOnly, 'deletePost', { group: 'g1' })).toThrow(
        'Access denied: posts:delete permission required',
      );
      const withDelete = makeContext({ mode: 'user', permissions: ['posts:delete'] });
      expect(() => requireToolPermission(withDelete, 'deletePost', { group: 'g1' })).not.toThrow();
    });

    it('enforces campaign updates independently of posts:create', () => {
      const createOnly = makeContext({ mode: 'user', permissions: ['posts:create'] });
      expect(() =>
        requireToolPermission(createOnly, 'campaignUpdate', { id: 'c1', name: 'x' }),
      ).toThrow('Access denied: posts:update permission required');
    });

    it('enforces read tools such as analytics/comments/media', () => {
      const createOnly = makeContext({ mode: 'user', permissions: ['posts:create'] });
      expect(() => requireToolPermission(createOnly, 'analyticsOverview', {})).toThrow(
        'Access denied: analytics:read permission required',
      );
      expect(() => requireToolPermission(createOnly, 'commentsInbox', {})).toThrow(
        'Access denied: comments:read permission required',
      );
      expect(() => requireToolPermission(createOnly, 'filesSearch', {})).toThrow(
        'Access denied: media:read permission required',
      );
    });

    it('accepts either channel read or post create for the channel list', () => {
      const channelReader = makeContext({ mode: 'user', permissions: ['channels:read'] });
      expect(() => requireToolPermission(channelReader, 'integrationList', {})).not.toThrow();
      const member = makeContext({ mode: 'user', permissions: ['posts:create'] });
      expect(() => requireToolPermission(member, 'integrationList', {})).not.toThrow();
      const analyticsOnly = makeContext({ mode: 'user', permissions: ['analytics:read'] });
      expect(() => requireToolPermission(analyticsOnly, 'integrationList', {})).toThrow(
        'Access denied: posts:create permission required',
      );
    });

    it('keeps the legacy mcp read/write split for dynamic tools', () => {
      const readToken = makeContext({ mode: 'mcp', scopes: ['mcp:read'] });
      expect(() =>
        requireToolPermission(readToken, 'runGenerator', { research: 'x' }),
      ).not.toThrow();
      expect(() =>
        requireToolPermission(readToken, 'runGenerator', { isPicture: true }),
      ).toThrow('mcp:posts:write scope required');
    });

    it('requires media:create or media:update for Designer by operation', () => {
      const createOnly = makeContext({ mode: 'user', permissions: ['media:create'] });
      expect(() => requireToolPermission(createOnly, 'designerDesign', {})).not.toThrow();
      expect(() =>
        requireToolPermission(createOnly, 'designerDesign', { designId: 'design-1' }),
      ).toThrow('Access denied: media:update permission required');
    });

    it('fails closed for an unregistered tool', () => {
      const ctx = makeContext({ mode: 'user', permissions: ['posts:create'] });
      expect(() => requireToolPermission(ctx, 'ghostTool', {})).toThrow(
        "no permission policy registered for tool 'ghostTool'",
      );
    });

    it('fails closed without an access context', () => {
      expect(() => requireToolPermission({ requestContext: { get: () => undefined } }, 'deletePost')).toThrow(
        'no access context',
      );
    });
  });

  describe('parseOrg', () => {
    it('parses organization context', () => {
      expect(parseOrg(makeOrgUserContext())).toEqual({ id: 'org-1', name: 'Acme' });
    });

    it('throws when organization is missing', () => {
      expect(() => parseOrg({ requestContext: { get: () => undefined } })).toThrow(
        'Organization context missing',
      );
    });

    it('throws when organization is invalid JSON', () => {
      const ctx = { requestContext: { get: () => 'not-json' } };
      expect(() => parseOrg(ctx)).toThrow('Organization context is not valid JSON');
    });

    it('throws when organization has no id (empty object)', () => {
      const ctx = { requestContext: { get: () => JSON.stringify({}) } };
      expect(() => parseOrg(ctx)).toThrow('Organization context missing id');
    });

    it('throws on the MCP auth wrapper shape (org nested, no top-level id)', () => {
      const ctx = {
        requestContext: {
          get: () =>
            JSON.stringify({ org: { id: 'o1' }, userId: 'u1', role: 'admin' }),
        },
      };
      expect(() => parseOrg(ctx)).toThrow('Organization context missing id');
    });
  });

  describe('parseUser', () => {
    it('parses user context', () => {
      expect(parseUser(makeOrgUserContext())).toEqual({ id: 'user-1' });
    });

    it('throws when user is missing', () => {
      expect(() => parseUser({ requestContext: { get: () => undefined } })).toThrow(
        'User context missing',
      );
    });

    it('throws when user has no id', () => {
      const ctx = { requestContext: { get: () => JSON.stringify({ name: 'no-id' }) } };
      expect(() => parseUser(ctx)).toThrow('User context missing id');
    });
  });

  describe('guardOutbound', () => {
    it('passes content through unchanged when no output chain is configured', async () => {
      const guardrailService = {
        checkOutput: vi.fn().mockResolvedValue('hello world'),
      };
      const result = await guardOutbound(guardrailService as any, 'hello world', {
        userId: 'user-1',
        orgId: 'org-1',
      });
      expect(result).toBe('hello world');
      expect(guardrailService.checkOutput).toHaveBeenCalledWith('hello world', {
        userId: 'user-1',
        orgId: 'org-1',
      });
    });

    it('returns transformed content when guardrail modifies it', async () => {
      const guardrailService = {
        checkOutput: vi.fn().mockResolvedValue('sanitized content'),
      };
      const result = await guardOutbound(guardrailService as any, 'raw content', {});
      expect(result).toBe('sanitized content');
    });

    it('rejects when guardrail blocks content', async () => {
      const guardrailService = {
        checkOutput: vi.fn().mockRejectedValue(new Error('Content blocked')),
      };
      await expect(guardOutbound(guardrailService as any, 'bad content', {})).rejects.toThrow(
        'Content blocked',
      );
    });
  });
});
