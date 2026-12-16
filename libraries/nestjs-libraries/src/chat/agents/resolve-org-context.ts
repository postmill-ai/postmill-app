import { getAuth } from '@postmill-ai/nestjs-libraries/chat/async.storage';

const getContextValue = (requestContext: any, key: string) => {
  if (!requestContext) return undefined;
  if (typeof requestContext.get === 'function') {
    return requestContext.get(key);
  }
  return requestContext[key];
};

// The two entrypoints store the tenant differently:
// - the copilot agent route stores the bare organization under `organization`;
// - the MCP entrypoints hand the raw Express `req.auth` wrapper
//   ({ org, userId, role }) to the MCP SDK, which forwards it as `authInfo`, and
//   @mastra/mcp copies `context.mcp.extra` entries verbatim onto the proxied
//   RequestContext before an `ask_*` agent tool runs. Model resolution happens
//   before any nested tool can call checkAuth(), so `authInfo` must be unwrapped
//   here — otherwise the agent's first model call runs with orgId=undefined and
//   throws "AI is not configured" for a fully configured organization.
const unwrapOrganization = (value: any): any => {
  if (!value) return undefined;
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (value.org) return value.org;
    if (value.organization) return value.organization;
  }
  return value;
};

const organizationId = (value: any): string | undefined => {
  const organization = unwrapOrganization(value);
  if (!organization) return undefined;

  if (typeof organization === 'string') {
    const trimmed = organization.trim();
    if (!trimmed) return undefined;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') return organizationId(parsed);
      if (typeof parsed === 'string') return organizationId(parsed);
    } catch {
      // Not JSON — treat the raw string as the organization id.
    }
    return trimmed;
  }

  return typeof organization?.id === 'string' && organization.id
    ? organization.id
    : undefined;
};

export const resolveOrgIdFromModelContext = (context: any): string | undefined => {
  const directOrgId = context?.orgId || context?.organizationId || context?.resourceId;
  if (typeof directOrgId === 'string' && directOrgId) {
    return directOrgId;
  }

  const requestContext = context?.requestContext;
  const fromRequestContext =
    organizationId(getContextValue(requestContext, 'organization')) ??
    organizationId(getContextValue(requestContext, 'authInfo'));
  if (fromRequestContext) return fromRequestContext;

  // Last resort: the request-scoped auth installed by the HTTP MCP entrypoints
  // (start.mcp.ts). Missing auth still resolves to undefined, so
  // unauthenticated calls fail closed.
  return organizationId(getAuth());
};
