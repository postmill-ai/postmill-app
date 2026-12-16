/**
 * Resolve the role an API key's granting user holds in the key's own
 * organization. Only an enabled membership counts: a removed member has no
 * row, and a seat-disabled member has a row with `disabled` set. Either way the
 * credential must fail closed — never fall back to a synthetic `member`/`owner`
 * role, which would keep a revoked membership's organization access alive.
 *
 * A roleless membership (legacy row with no roleId) still maps to `member`,
 * matching the pre-existing behaviour for real members.
 */
export interface ApiKeyMembership {
  organizationId: string;
  disabled?: boolean;
  roleRef?: { key?: string | null } | null;
}

export interface ApiKeyWithMemberships {
  organizationId: string;
  user: {
    organizations?: ApiKeyMembership[] | null;
  };
}

export function resolveApiKeyRole(apiKey: ApiKeyWithMemberships): string | null {
  const membership = apiKey.user.organizations?.find(
    (org) => org.organizationId === apiKey.organizationId,
  );

  if (!membership || membership.disabled) {
    return null;
  }

  return membership.roleRef?.key ?? 'member';
}
