// MCP scope resolution shared by the MCP transports, the OAuth consent route,
// and the API-key path. Kept dependency-free so controllers can use the role
// ceiling without importing the MCP server runtime.

export const DEFAULT_MCP_SCOPES = ['mcp:read'];
export const ORG_API_KEY_MCP_SCOPES = ['mcp:read', 'mcp:posts:write'];
export const KNOWN_MCP_SCOPES = ['mcp:read', 'mcp:posts:write', 'mcp:admin'];

export interface McpRoleRef {
  key?: string | null;
  isSystem?: boolean;
}

// Only system owner/admin roles (or a role-less platform super-admin) may hold
// `mcp:posts:write`. Non-system/custom roles are deliberately capped at read.
export function orgApiKeyMcpScopes(
  role: McpRoleRef | null | undefined,
  isSuperAdmin: boolean,
): string[] {
  const privileged = (!role && isSuperAdmin) ||
    (role?.isSystem === true && (role.key === 'owner' || role.key === 'admin'));
  return privileged ? [...ORG_API_KEY_MCP_SCOPES] : [...DEFAULT_MCP_SCOPES];
}

// Map a persisted OAuth `scope` string (space/comma separated) to the MCP scope
// set, intersecting with the known scopes and flooring at DEFAULT_MCP_SCOPES so
// legacy rows (empty/absent scope) keep working. Without this, granted write
// scopes were ignored and every pos_ token was read-only.
export function mapPersistedScopes(scope: string | null | undefined): string[] {
  const granted = (scope ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => KNOWN_MCP_SCOPES.includes(s));
  return Array.from(new Set([...DEFAULT_MCP_SCOPES, ...granted]));
}

/**
 * Intersect resolved scopes with the granting user's CURRENT role ceiling.
 * OAuth `pos_` tokens and API keys both pass through this same ceiling so a
 * viewer/member token can never gain write tools from its consented scope
 * alone, and a role demotion takes effect on the next request.
 */
export function clampMcpScopesToRole(
  scopes: string[],
  role: McpRoleRef | null | undefined,
  isSuperAdmin: boolean,
): string[] {
  const allowed = new Set(orgApiKeyMcpScopes(role, isSuperAdmin));
  return scopes.filter((scope) => allowed.has(scope));
}

/**
 * Consent-time clamp for POST /oauth/authorize: drop MCP scopes above the
 * approving user's current role so they are never persisted on the
 * authorization row. Non-MCP tokens are preserved; the `mcp:read` floor is
 * always persisted so token exchange cannot fall back to an unapproved scope
 * from the request body.
 */
export function clampConsentScopeToRole(
  scope: string | null | undefined,
  role: McpRoleRef | null | undefined,
  isSuperAdmin: boolean,
): string {
  const allowed = new Set(orgApiKeyMcpScopes(role, isSuperAdmin));
  const kept = (scope ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !KNOWN_MCP_SCOPES.includes(s) || allowed.has(s));
  if (!kept.includes('mcp:read')) {
    kept.push('mcp:read');
  }
  return Array.from(new Set(kept)).join(' ');
}
