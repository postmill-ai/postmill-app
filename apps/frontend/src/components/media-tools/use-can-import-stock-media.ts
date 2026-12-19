'use client';

import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';

/**
 * Stock browser actions import through `POST /files/import`, which requires
 * `media:create`. Resolve that once per stock browser so every surface that
 * renders one (the media picker, the Designer Elements panel) hides the import
 * action from read-only roles instead of letting them click into a 403.
 *
 * An explicit `override` lets a parent that already resolved the same
 * permission decide for its children (the media picker does this).
 */
export const useCanImportStockMedia = (override?: boolean): boolean => {
  const permissions = usePermissions();
  if (override !== undefined) return override;
  // Render optimistically until permissions resolve (the documented RBAC
  // convention); hide only once they settle against the role.
  return !permissions.isResolved || permissions.hasPermission('media', 'create');
};
