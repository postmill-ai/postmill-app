export interface HostPermissionSources {
  frontendUrl?: string;
  backendUrl?: string;
  providerPermissions?: string[];
}

/**
 * Normalize a URL or Chrome match pattern into a `host_permissions` entry.
 * The extension's cookie refresh POSTs JSON to the configured backend, so the
 * production manifest must grant the backend origin — not just the store URL.
 */
function toHostPermission(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (trimmed.endsWith('/*')) return trimmed;
  return `${trimmed.replace(/\/+$/, '')}/*`;
}

export function buildHostPermissions({
  frontendUrl,
  backendUrl,
  providerPermissions = [],
}: HostPermissionSources): string[] {
  const permissions = [frontendUrl, backendUrl, ...providerPermissions]
    .map(toHostPermission)
    .filter((permission): permission is string => !!permission);

  return [...new Set(permissions)];
}
