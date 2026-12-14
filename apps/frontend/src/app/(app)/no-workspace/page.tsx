'use client';

import { useState, useSyncExternalStore } from 'react';
import { EmptyState } from '@postmill-ai/frontend/components/ui/empty-state';
import { LogoutComponent } from '@postmill-ai/frontend/components/layout/logout.component';
import {
  consumeNoWorkspaceSavedMedia,
  type NoWorkspaceSavedMediaNotice,
} from '@postmill-ai/frontend/components/layout/no.workspace';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

/**
 * One-shot store for the saved-media handoff. The first client snapshot consumes
 * the sessionStorage entry and keeps the count, so the handoff cannot be replayed
 * by a later visit or another account in the same tab. Keeping it in a store
 * (rather than state set from an effect) also keeps the hydration render at the
 * server snapshot instead of tripping a hydration mismatch.
 */
function createSavedMediaNoticeStore() {
  let notice: NoWorkspaceSavedMediaNotice | null | undefined;
  const read = () => {
    if (notice === undefined) {
      notice = consumeNoWorkspaceSavedMedia();
    }
    return notice?.count ?? 0;
  };
  return {
    subscribe: () => () => {},
    getSnapshot: read,
  };
}

export default function NoWorkspacePage() {
  const t = useT();
  const [noticeStore] = useState(createSavedMediaNoticeStore);
  const savedMediaCount = useSyncExternalStore(
    noticeStore.subscribe,
    noticeStore.getSnapshot,
    () => 0
  );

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
