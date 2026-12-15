'use client';

import { FC, useMemo } from 'react';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import i18next from 'i18next';
import { useRouter } from 'next/navigation';
import { useInboxPreview } from '../hooks/useInboxPreview';
import { dayjsForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import { ChannelAvatar } from '@postmill-ai/frontend/components/analytics/kit/channel-avatar';
import { TabSkeleton } from '@postmill-ai/frontend/components/analytics/kit/states';
import { ChannelIdentity } from '@postmill-ai/frontend/components/shared/channel-identity';
import { OnboardingEmptyState } from '@postmill-ai/frontend/components/ui/onboarding-empty-state';
import { InboxIcon } from '@postmill-ai/frontend/components/ui/icons';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

dayjs.extend(relativeTime);

const snippet = (content: string, max = 60) => {
  const text = content.replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max) + '…' : text;
};

export const InboxWidget: FC<{ unreadCount?: number }> = ({ unreadCount }) => {
  const router = useRouter();
  const t = useT();
  const { data, isLoading } = useInboxPreview(4);

  const comments = data?.comments ?? [];
  // The preview is capped at 4, so its length is not the unread total. The
  // dashboard already has the true count from /dashboard/summary.
  const totalUnread = unreadCount ?? comments.length;

  if (isLoading) return <TabSkeleton variant="list" />;
  if (!comments.length) {
    return (
      <OnboardingEmptyState
        panel
        icon={<InboxIcon />}
        title={t('home_inbox_empty_title', 'No unread comments')}
        description={t(
          'comment_inbox.no_comments_description',
          'Comments on your published posts will show up here.'
        )}
        topic="inbox"
      />
    );
  }

  return (
    <div className="flex flex-col gap-[8px]">
      <div className="flex items-center gap-[8px] mb-[4px]">
        <span className="text-[13px] font-medium text-textColor">
          {t('n_unread', '{{count}} unread', { count: totalUnread })}
        </span>
        {data?.nextCursor && (
          <span className="text-[11px] text-newTableText">
            {t('showing_4', 'showing 4')}
          </span>
        )}
      </div>
      {comments.map((comment) => (
        <button
          key={comment.id}
          type="button"
          // Land on the reply itself, unread-filtered so it's on page one.
          onClick={() =>
            router.push(`/replies?unreadOnly=true&comment=${comment.id}`)
          }
          className="flex items-start gap-[10px] p-[10px] rounded-[10px] bg-newTableHeader border border-newTableBorder hover:border-newTableText transition-colors text-start"
        >
          <ChannelAvatar
            src={comment.authorPicture ?? undefined}
            identifier={comment.post?.integration?.providerIdentifier ?? undefined}
            name={comment.authorName}
            size={28}
          />
          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between gap-[8px]">
              <span className="text-[12px] font-medium text-textColor truncate">
                {comment.authorName}
              </span>
              <span className="text-[11px] text-newTableText shrink-0">
                {dayjsForLanguage(
                  comment.platformCreatedAt,
                  i18next.resolvedLanguage
                ).fromNow()}
              </span>
            </div>
            <p className="text-[12px] text-newTableText truncate">
              {snippet(comment.content)}
            </p>
            {comment.post?.integration && (
              <div className="mt-[4px] flex items-center gap-[4px] text-[10px] text-newTableText">
                <ChannelIdentity
                  variant="compact"
                  identifier={comment.post.integration.providerIdentifier}
                  providerName={comment.post.integration.providerName}
                  accountName={comment.post.integration.name}
                  size={12}
                />
              </div>
            )}
          </div>
        </button>
      ))}
    </div>
  );
};
