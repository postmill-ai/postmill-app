import type { Integration, Post, Tags } from '@prisma/client';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';

export type CalendarPost = Post & {
  integration: Integration | null;
  color?: string | null;
  campaignColor?: string | null;
  tags: { tag: Tags }[];
  lastViews?: number | null;
  lastLikes?: number | null;
  lastComments?: number | null;
  commentCount?: number;
  unreadComments?: number;
  thumb?: { path: string; count: number } | null;
};

export const NO_CAMPAIGN_FILTER = '__no_campaign__';

export const matchesCampaignFilter = (
  post: Pick<CalendarPost, 'campaignId'>,
  selected: string[]
) =>
  !selected.length ||
  (post.campaignId
    ? selected.includes(post.campaignId)
    : selected.includes(NO_CAMPAIGN_FILTER));

export type CalendarDisplayStatus =
  | 'FAILED'
  | 'IN_REVIEW'
  | 'PUBLISHING'
  | 'SCHEDULED'
  | 'DRAFT'
  | 'PUBLISHED';

export interface CalendarCardModel {
  key: string;
  minute: string;
  group: string;
  post: CalendarPost;
  posts: CalendarPost[];
  status: CalendarDisplayStatus;
}

const statusPriority: Record<CalendarDisplayStatus, number> = {
  FAILED: 0,
  IN_REVIEW: 1,
  PUBLISHING: 2,
  SCHEDULED: 3,
  DRAFT: 4,
  PUBLISHED: 5,
};

// Campaign drafts created before the approval flow (or tagged into a campaign
// later) can have no stored status. Planning and the post-detail rail treat
// those as pending, so every calendar surface must resolve them the same way.
// Only drafts can be pending: a scheduled or published post is never inferred
// pending from its campaign alone. Approval only applies to campaign posts — a
// detached draft can still carry a historical approvalStatus but must read as a
// plain draft both on cards and in the approval filter.
export const calendarApprovalStatus = (
  post: Pick<CalendarPost, 'state' | 'approvalStatus' | 'campaignId'>
): string | null =>
  post.campaignId
    ? post.approvalStatus ||
      (post.state === 'DRAFT' ? 'pending' : null)
    : null;

export const calendarPostStatus = (
  post: Pick<
    CalendarPost,
    'state' | 'approvalStatus' | 'publishDate' | 'intervalInDays' | 'campaignId'
  >,
  now = new Date()
): CalendarDisplayStatus => {
  if (post.state === 'ERROR') return 'FAILED';
  if (post.state === 'DRAFT') {
    return calendarApprovalStatus(post) === 'pending' ? 'IN_REVIEW' : 'DRAFT';
  }
  if (post.state === 'PUBLISHING') return 'PUBLISHING';
  if (post.state === 'QUEUE') return 'SCHEDULED';
  if (
    post.state === 'PUBLISHED' &&
    !!post.intervalInDays &&
    post.intervalInDays > 0 &&
    newDayjs(post.publishDate).isAfter(newDayjs(now))
  ) {
    return 'SCHEDULED';
  }
  return 'PUBLISHED';
};

export const calendarPostMinute = (post: CalendarPost) =>
  newDayjs(post.publishDate).format('YYYY-MM-DDTHH:mm');

export const createCalendarCard = (
  post: CalendarPost,
  posts: CalendarPost[] = [post]
): CalendarCardModel => {
  const minute = calendarPostMinute(post);
  const status = posts.reduce<CalendarDisplayStatus>(
    (current, candidate) =>
      statusPriority[calendarPostStatus(candidate)] < statusPriority[current]
        ? calendarPostStatus(candidate)
        : current,
    calendarPostStatus(post)
  );
  return {
    key: `${post.group}:${minute}`,
    minute,
    group: post.group,
    post,
    posts,
    status,
  };
};

export const groupCalendarPosts = (posts: CalendarPost[]) => {
  const cards = new Map<string, CalendarCardModel & { posts: CalendarPost[] }>();
  for (const post of posts) {
    const key = `${post.group}:${calendarPostMinute(post)}`;
    const existing = cards.get(key);
    if (existing) {
      existing.posts.push(post);
      existing.status = createCalendarCard(existing.post, existing.posts).status;
    } else {
      cards.set(key, createCalendarCard(post));
    }
  }
  return [...cards.values()];
};

export const clusterCalendarCards = (cards: CalendarCardModel[]) => {
  const rows: CalendarCardModel[][] = [];
  let currentMinute: string | undefined;
  const sorted = [...cards].sort((a, b) => a.minute.localeCompare(b.minute));
  for (const card of sorted) {
    if (card.minute !== currentMinute) {
      rows.push([card]);
      currentMinute = card.minute;
    } else {
      rows[rows.length - 1].push(card);
    }
  }
  return rows;
};
