'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { EmptyState } from '@postmill-ai/frontend/components/ui/empty-state';
import { LogoutComponent } from '@postmill-ai/frontend/components/layout/logout.component';
import {
  clearNoWorkspaceSavedMedia,
  readNoWorkspaceSavedMedia,
} from '@postmill-ai/frontend/components/layout/no.workspace';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

// The notice lives in sessionStorage, so read it through React's external-store
// API: the server snapshot is "nothing saved", and the client re-renders with
// the real value after hydration instead of tripping a hydration mismatch.
const subscribeToSavedMediaNotice = () => () => {};

const getSavedMediaCount = () => readNoWorkspaceSavedMedia()?.count ?? 0;

const getServerSavedMediaCount = () => 0;

export default function NoWorkspacePage() {
  const t = useT();
  const savedMediaCount = useSyncExternalStore(
    subscribeToSavedMediaNotice,
    getSavedMediaCount,
    getServerSavedMediaCount
  );

  // The count decides whether the block renders; names are supporting detail.
  const savedMediaNames =
    savedMediaCount > 0 ? (readNoWorkspaceSavedMedia()?.names ?? []) : [];

  // Drop the handoff when the user leaves, so it does not resurface on a later
  // visit. It stays for the whole visit; app-shell polls re-read the same value.
  useEffect(() => () => clearNoWorkspaceSavedMedia(), []);

  return (
    <main className="min-h-[60vh] flex items-center justify-center p-[24px]">
      <div className="w-full max-w-[480px] flex flex-col gap-[16px]">
        {savedMediaCount > 0 && (
          <div
            role="status"
            className="bg-newBgColorInner border border-newTableBorder rounded-[12px] p-[16px] text-start"
          >
            <div className="text-[14px] font-[600] text-textColor">
              {t(
                'no_workspace_saved_media_title',
                'Your upload reached the Files library'
              )}
            </div>
            <div className="mt-[4px] text-[13px] text-newTableText">
              {t(
                'no_workspace_saved_media_description',
                '{{count}} files finished saving just before your workspace access changed. If your access is restored, you will find them in the Files library.',
                { count: savedMediaCount }
              )}
            </div>
            {savedMediaNames.length > 0 && (
              <ul className="mt-[8px] space-y-[2px] text-[13px] text-newTableText">
                {savedMediaNames.map((name) => (
                  <li key={name} className="truncate">
                    {name}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <EmptyState
          title={t('no_workspace_title', 'No active workspace')}
          description={t(
            'no_workspace_description',
            'You are not a member of an active workspace. Ask a workspace owner to send you a new invitation, or sign out and use a different account.'
          )}
          action={<LogoutComponent />}
        />
      </div>
    </main>
  );
}
