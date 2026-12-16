'use client';

import Link from 'next/link';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useReturnUrl } from '@postmill-ai/frontend/app/(app)/auth/return.url.component';
import { navigateAfterAuth } from '@postmill-ai/frontend/components/auth/sso-popup';

// Shown after a successful sign-in that could not join the inviting workspace.
// The backend suppresses its `reload` header in that case, so this notice also
// owns the navigation: the link lands the same way the reload would, honouring
// a stored returnUrl (e.g. /oauth/authorize) before /dashboard.
export function InviteNotice({ inviteError }: { inviteError?: string | null }) {
  const t = useT();
  const { getAndClear: getAndClearReturnUrl } = useReturnUrl();

  const message =
    inviteError === 'invitation_already_used'
      ? t('invitation_already_used', 'This invitation has already been used.')
      : inviteError === 'workspace_plan_requires_upgrade'
        ? t(
            'invitation_workspace_plan_requires_upgrade',
            "This workspace can't add members on its current plan."
          )
        : inviteError
          ? t(
              'invitation_join_failed',
              'You signed in, but could not join the invited workspace.'
            )
          : null;

  if (!message) {
    return null;
  }

  return (
    <div
      className="bg-amber-500/10 border border-amber-500/30 rounded-[10px] p-4 mb-4"
      role="alert"
    >
      <p className="text-amber-400 text-sm mb-2">{message}</p>
      <Link
        href="/dashboard"
        onClick={(e) => {
          e.preventDefault();
          navigateAfterAuth('reload', getAndClearReturnUrl);
        }}
        className="text-amber-400 underline hover:font-bold text-sm"
      >
        {t('continue_to_dashboard', 'Continue to dashboard')}
      </Link>
    </div>
  );
}
