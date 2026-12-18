import { describe, it, expect } from 'vitest';
import { MCPServer } from '@mastra/mcp';
import { RequestContext } from '@mastra/core/di';
import { runWithContext } from '@postmill-ai/nestjs-libraries/chat/async.storage';
import { resolveOrgIdFromModelContext } from './resolve-org-context';

class FakeRequestContext {
  private store = new Map<string, any>();
  get(key: string) {
    return this.store.get(key);
  }
  set(key: string, value: any) {
    this.store.set(key, value);
  }
}

const mcpAuthWrapper = (orgId: string, name = 'Acme') => ({
  org: { id: orgId, name },
  userId: 'user-1',
  role: 'owner',
});

describe('resolveOrgIdFromModelContext', () => {
  it('reads a direct org id from the model context', () => {
    expect(resolveOrgIdFromModelContext({ orgId: 'org-direct' })).toBe('org-direct');
    expect(resolveOrgIdFromModelContext({ organizationId: 'org-direct' })).toBe('org-direct');
    expect(resolveOrgIdFromModelContext({ resourceId: 'org-direct' })).toBe('org-direct');
  });

  it('reads an object organization from the request context', () => {
    const requestContext = new FakeRequestContext();
    requestContext.set('organization', { id: 'org-object' });
    expect(resolveOrgIdFromModelContext({ requestContext })).toBe('org-object');
  });

  it('reads a JSON-stringified organization from the request context', () => {
    const requestContext = new FakeRequestContext();
    requestContext.set('organization', JSON.stringify({ id: 'org-json' }));
    expect(resolveOrgIdFromModelContext({ requestContext })).toBe('org-json');
  });

  it('unwraps the MCP { org, userId, role } authInfo wrapper stored on the request context', () => {
    // @mastra/mcp copies `context.mcp.extra` onto the proxied RequestContext
    // before running an `ask_*` agent tool, so the authenticated org lands under
    // `authInfo` — not `organization`.
    const requestContext = new FakeRequestContext();
    requestContext.set('authInfo', mcpAuthWrapper('org-authinfo'));
    expect(resolveOrgIdFromModelContext({ requestContext })).toBe('org-authinfo');
  });

  it('accepts a bare organization object stored under authInfo', () => {
    const requestContext = new FakeRequestContext();
    requestContext.set('authInfo', { id: 'org-bare-authinfo' });
    expect(resolveOrgIdFromModelContext({ requestContext })).toBe('org-bare-authinfo');
  });

  it('falls back to the request-scoped auth when the model context carries none', () => {
    const resolved = runWithContext({ requestId: 'req-1', auth: { id: 'org-als' } }, () =>
      resolveOrgIdFromModelContext({ requestContext: new FakeRequestContext() }),
    );
    expect(resolved).toBe('org-als');
  });

  it('fails closed (undefined) when no organization can be resolved', () => {
    expect(resolveOrgIdFromModelContext({})).toBeUndefined();
    expect(resolveOrgIdFromModelContext({ requestContext: new FakeRequestContext() })).toBeUndefined();

    const requestContext = new FakeRequestContext();
    requestContext.set('authInfo', { userId: 'user-1', role: 'owner' });
    expect(resolveOrgIdFromModelContext({ requestContext })).toBeUndefined();
  });
});

describe('MCP ask_* agent tools — organization resolution before the model call', () => {
  it('resolves the authenticated org via @mastra/mcp agent-tool conversion', async () => {
    const seen: Array<string | undefined> = [];
    const agent = {
      name: 'postmill',
      getDescription: () => 'Supervisor agent',
      // Mirrors Mastra's model resolver: `model({ requestContext })`.
      generate: async (_message: string, options: any) => {
        seen.push(resolveOrgIdFromModelContext({ requestContext: options.requestContext }));
        return { text: 'ok' };
      },
    };
    const server = new MCPServer({
      name: 'test-mcp',
      version: '1.0.0',
      tools: {},
      agents: { postmill: agent },
    } as any);

    const askPostmill = (server as any).convertedTools.ask_postmill;
    expect(askPostmill).toBeDefined();

    const requestContext = new RequestContext();
    await askPostmill.execute(
      { message: 'what channels are connected?' },
      {
        requestContext,
        mcp: { extra: { authInfo: mcpAuthWrapper('org-mcp-agent') } },
      },
    );

    expect(seen).toEqual(['org-mcp-agent']);
  });
});
