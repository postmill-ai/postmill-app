'use client';

import { useCallback, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';

/**
 * Shared self-service "Leave organization" action (KAN-1566).
 *
 * The backend switches the `showorg` cookie to the caller's next active org (or
 * clears it); this hook only lands the browser on the right surface afterwards.
 */
export const useLeaveOrganization = () => {
  const fetch = useFetch();
  const toast = useToaster();
  const t = useT();
  const [leaving, setLeaving] = useState(false);

  const leave = useCallback(async () => {
    if (
      !(await deleteDialog(
        t(
          'leave_organization_confirm',
          'Leave this organization? You will lose access to its posts, media, and settings.'
        ),
        t('leave_organization', 'Leave organization'),
        t('leave_organization', 'Leave organization')
      ))
    ) {
      return;
    }

    setLeaving(true);
    try {
      const response = await fetch('/settings/team/leave', { method: 'POST' });
      if (!response.ok) {
        const body = await response.json().catch(() => ({} as any));
        const message = Array.isArray(body?.message)
          ? body.message.join(', ')
          : body?.message;
        toast.show(
          message ||
            t(
              'leave_organization_failed',
              'Could not leave the organization'
            ),
          'warning'
        );
        return;
      }

      const body = await response.json().catch(() => ({} as any));
      window.location.href = body?.nextOrgId ? '/dashboard' : '/no-workspace';
    } catch {
      toast.show(
        t('leave_organization_failed', 'Could not leave the organization'),
        'warning'
      );
    } finally {
      setLeaving(false);
    }
  }, [fetch, toast, t]);

  return { leave, leaving };
};
