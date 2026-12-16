'use client';

import { useCallback } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';

export interface EffectivePermissionsResponse {
  role: string | null;
  isSystem: boolean;
  permissions: string[];
  isSuperAdmin: boolean;
}

export interface UsePermissionsResult {
  /** true once the permission set has been fetched (or fetching failed) */
  isLoaded: boolean;
  /** true only when the fetch finished successfully */
  isResolved: boolean;
  /**
   * true when the fetch failed without any permission data. SWR keeps retrying
   * in the background, but a gated screen must offer an explanation and a manual
   * recovery path now instead of staying blank until a retry happens to succeed.
   */
  isError: boolean;
  role: string | null;
  isSystem: boolean;
  isSuperAdmin: boolean;
  isOwner: boolean;
  isAdmin: boolean;
  hasPermission: (resource: string, action: string) => boolean;
  refresh: () => void;
}

/**
 * Effective RBAC permissions for the acting member in the current org,
 * resolved server-side by GET /settings/roles/me (the same resolution the
 * backend OrgRbacGuard enforces with). `manage` on a resource implies every
 * action on it; platform super-admins pass every check.
 *
 * UI gating only — the backend remains the enforcement point (403).
 */
export const usePermissions = (): UsePermissionsResult => {
  const fetch = useFetch();

  const load = useCallback(async (): Promise<EffectivePermissionsResponse> => {
    const res = await fetch('/settings/roles/me');
    if (!res.ok) {
      throw new Error('Failed to load permissions');
    }
    return res.json();
  }, [fetch]);

  const { data, error, isLoading, mutate } =
    useSWR<EffectivePermissionsResponse>('/settings/roles/me', load, {
      revalidateOnFocus: false,
      revalidateOnReconnect: true,
      // Gate-critical: the app-wide SWRConfig stops retrying after 3 attempts, and a
      // backend restart (every deploy hard-restarts it) can outlast that — leaving
      // permissions unresolved for the rest of the session. Keep retrying (SWR's
      // exponential backoff) for long enough to ride out a restart. A gated screen
      // renders `isError` while this continues, so the wait is never a blank page.
      errorRetryCount: 10,
    });

  const hasPermission = useCallback(
    (resource: string, action: string): boolean => {
      if (!data) {
        return false;
      }
      if (data.isSuperAdmin) {
        return true;
      }
      const permissions = Array.isArray(data.permissions)
        ? data.permissions
        : [];
      return (
        permissions.includes(`${resource}:manage`) ||
        permissions.includes(`${resource}:${action}`)
      );
    },
    [data]
  );

  const refresh = useCallback(() => {
    mutate();
  }, [mutate]);

  return {
    isLoaded: !isLoading && (data !== undefined || error !== undefined),
    isResolved: data !== undefined,
    isError: error !== undefined && data === undefined,
    role: data?.role ?? null,
    isSystem: data?.isSystem ?? false,
    isSuperAdmin: data?.isSuperAdmin ?? false,
    isOwner:
      (data?.isSystem === true && data.role === 'owner') ||
      (data?.isSuperAdmin ?? false),
    isAdmin:
      (data?.isSystem === true && (data.role === 'owner' || data.role === 'admin')) ||
      (data?.isSuperAdmin ?? false),
    hasPermission,
    refresh,
  };
};
