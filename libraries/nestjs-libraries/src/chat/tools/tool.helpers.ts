import { GuardrailService } from '@postmill-ai/nestjs-libraries/ai/governance/guardrail.service';
import {
  resolveToolPolicy,
  type PermissionAction,
  type ToolPermissionRequirement,
} from '@postmill-ai/nestjs-libraries/chat/tools/tool-permissions';

export type { PermissionAction } from '@postmill-ai/nestjs-libraries/chat/tools/tool-permissions';

type AccessMode = {
  mode: string;
  scopes?: string[];
  // comms only: the confirmation id of a parked outward action the user has
  // just approved in chat — lets CommsConfirmationGate run that one call.
  confirmed?: string;
  // user/comms only: effective permissions resolved from the acting member's
  // current organization role at the start of the turn. Absent means deny.
  permissions?: string[];
  role?: string;
  // user only: mirrors OrgRbacGuard's super-admin bypass.
  superAdmin?: boolean;
};

function _get(context: any, key: string): string | undefined {
  return context?.requestContext?.get(key);
}

export function getAccess(context?: any): AccessMode | null {
  const raw = _get(context, 'access');
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AccessMode;
  } catch {
    return null;
  }
}

export function parseOrg(context?: any): { id: string; [key: string]: any } {
  const raw = _get(context, 'organization');
  if (!raw) {
    throw new Error('Organization context missing');
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Organization context is not valid JSON');
  }
  // Fail closed: without a concrete id, Prisma 6 omits `where: { organizationId:
  // undefined }` and every org-scoped query goes cross-tenant. Mirror parseUser.
  if (!parsed?.id) {
    throw new Error('Organization context missing id');
  }
  return parsed;
}

export function parseUser(context?: any): { id: string } {
  const raw = _get(context, 'user');
  if (!raw) {
    throw new Error('User context missing');
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('User context is not valid JSON');
  }
  if (!parsed?.id) {
    throw new Error('User context missing id');
  }
  return parsed;
}

function _assertRbacPermission(
  access: AccessMode,
  resource: string,
  action: PermissionAction,
): void {
  if (access.superAdmin) {
    return;
  }
  // Resolved at the turn boundary by CopilotController / CommsAgentActivity.
  // A missing set is a bug or an unauthenticated path — never treat it as full
  // access (the old behaviour this guard replaces).
  if (!Array.isArray(access.permissions)) {
    throw new Error(
      `Access denied: ${resource}:${action} permission required (no effective permissions resolved)`,
    );
  }
  if (
    access.permissions.includes(`${resource}:manage`) ||
    access.permissions.includes(`${resource}:${action}`)
  ) {
    return;
  }
  throw new Error(`Access denied: ${resource}:${action} permission required`);
}

function _assertRbacRequirement(
  access: AccessMode,
  requirement: ToolPermissionRequirement,
): void {
  if ('anyOf' in requirement) {
    let lastError: unknown;
    for (const alternative of requirement.anyOf) {
      try {
        _assertRbacPermission(access, alternative.resource, alternative.action);
        return;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('Access denied: no matching permission');
  }
  _assertRbacPermission(access, requirement.resource, requirement.action);
}

export function requireRead(context?: any, resource?: string): void {
  const access = getAccess(context);
  if (!access) {
    throw new Error('Read access denied: no access context');
  }
  if (access.mode === 'user' || access.mode === 'comms') {
    if (!resource) {
      throw new Error('Read access denied: resource required');
    }
    _assertRbacPermission(access, resource, 'read');
    return;
  }
  if (access.mode === 'headless') {
    return;
  }
  if (access.mode === 'mcp') {
    if (!access.scopes?.includes('mcp:read')) {
      throw new Error('Read access denied: mcp:read scope required');
    }
    return;
  }
  throw new Error(`Read access denied: unrecognized mode '${access.mode}'`);
}

export function requireWrite(
  context?: any,
  resource?: string,
  action: Exclude<PermissionAction, 'read'> = 'update',
): void {
  const access = getAccess(context);
  if (!access) {
    throw new Error('Write access denied: no access context');
  }
  // 'comms' = an inbound chat-app turn on behalf of a real, connect-code-verified
  // org user (CommsUserLink) — RBAC is resolved from that user's current role.
  if (access.mode === 'user' || access.mode === 'comms') {
    if (!resource) {
      throw new Error('Write access denied: resource required');
    }
    _assertRbacPermission(access, resource, action);
    return;
  }
  if (access.mode === 'mcp') {
    if (!access.scopes?.includes('mcp:posts:write')) {
      throw new Error('Write access denied: mcp:posts:write scope required');
    }
    return;
  }
  if (access.mode === 'headless') {
    throw new Error('Write access denied: headless runs are read-only');
  }
  throw new Error(`Write access denied: unrecognized mode '${access.mode}'`);
}

/**
 * Enforces the policy registered for an agent tool.
 *
 * - `user` / `comms`: exact effective RBAC permission(s) from the acting
 *   member's current role, same as the tool's REST counterpart.
 * - `mcp`: the legacy coarse scope check (`mcp:read` / `mcp:posts:write`); the
 *   API key/credential is the authorization for that public surface.
 * - `headless`: reads only.
 *
 * Unknown tools fail closed.
 */
export function requireToolPermission(
  context: any,
  toolName: string,
  inputData?: unknown,
): void {
  const policy = resolveToolPolicy(toolName, inputData);
  if (!policy) {
    throw new Error(`Access denied: no permission policy registered for tool '${toolName}'`);
  }

  const access = getAccess(context);
  if (!access) {
    throw new Error(
      `${policy.access === 'read' ? 'Read' : 'Write'} access denied: no access context`,
    );
  }

  if (access.mode === 'user' || access.mode === 'comms') {
    for (const requirement of policy.permissions) {
      _assertRbacRequirement(access, requirement);
    }
    return;
  }

  if (policy.access === 'read') {
    requireRead(context, 'posts');
    return;
  }
  requireWrite(context, 'posts', 'update');
}

export function normalizeTimezone(tz?: string): string {
  if (!tz) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

export async function guardOutbound(
  guardrailService: GuardrailService,
  content: string,
  options: { userId?: string; orgId?: string }
): Promise<string> {
  return guardrailService.checkOutput(content, options);
}
