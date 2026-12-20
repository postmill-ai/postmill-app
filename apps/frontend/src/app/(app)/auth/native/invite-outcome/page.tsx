export const dynamic = 'force-dynamic';

import { Metadata } from 'next';
import { InviteNotice } from '@postmill-ai/frontend/components/auth/invite-notice';
import { sameOriginPath } from '@postmill-ai/frontend/lib/return-url';
import {
  DEFAULT_CONTINUE_PATH,
  INVITE_ERROR_PARAM,
  CONTINUE_PARAM,
} from '@postmill-ai/frontend/lib/native-invite-outcome';

export const metadata: Metadata = {
  title: `Postmill Login`,
  description: '',
};

const INVITE_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

// Landing page for the native (pre-hydration / no-JavaScript) login form after
// a successful sign-in that could not join the invited workspace. The native
// login route relays the session cookies here with the refusal reason and a
// sanitized continue destination.
export default async function NativeInviteOutcomePage(params: {
  searchParams: Promise<{
    [INVITE_ERROR_PARAM]?: string;
    [CONTINUE_PARAM]?: string;
  }>;
}) {
  const searchParams = await params.searchParams;
  const rawError = searchParams[INVITE_ERROR_PARAM];
  const inviteError =
    typeof rawError === 'string' && INVITE_ERROR_CODE.test(rawError)
      ? rawError
      : null;
  const rawContinue = searchParams[CONTINUE_PARAM];
  const continueHref =
    sameOriginPath(typeof rawContinue === 'string' ? rawContinue : undefined) ??
    DEFAULT_CONTINUE_PATH;

  return (
    <div className="flex flex-col gap-[16px] flex-1">
      <InviteNotice inviteError={inviteError} continueHref={continueHref} />
    </div>
  );
}
