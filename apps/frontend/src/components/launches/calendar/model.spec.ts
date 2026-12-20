import { describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';
import {
  CalendarPost,
  calendarApprovalStatus,
  calendarPostStatus,
  clusterCalendarCards,
  createCalendarCard,
  groupCalendarPosts,
  matchesCampaignFilter,
  NO_CAMPAIGN_FILTER,
} from './model';

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: (...args: any[]) => dayjs(...args),
}));

const post = (
  id: string,
  group: string,
  publishDate: string,
  state: CalendarPost['state'] = 'QUEUE',
  approvalStatus?: string | null,
  campaignId: string | null = null
) =>
  ({
    id,
    group,
    publishDate: new Date(publishDate),
    state,
    approvalStatus,
    campaignId,
    integration: { id: `integration-${id}`, providerIdentifier: 'instagram' },
    tags: [],
  } as CalendarPost);

describe('calendar card model', () => {
  it('combines only rows with the same group and minute', () => {
    const first = post('one', 'group-a', '2030-01-01T10:00:10Z');
    const second = post('two', 'group-a', '2030-01-01T10:00:50Z');
    const otherGroup = post('three', 'group-b', '2030-01-01T10:00:00Z');
    const otherMinute = post('four', 'group-a', '2030-01-01T10:01:00Z');

    const cards = groupCalendarPosts([first, second, otherGroup, otherMinute]);

    expect(cards).toHaveLength(3);
    expect(cards[0].posts.map((candidate) => candidate.id)).toEqual(['one', 'two']);
    expect(cards[1].posts.map((candidate) => candidate.id)).toEqual(['three']);
    expect(cards[2].posts.map((candidate) => candidate.id)).toEqual(['four']);
  });

  it('clusters different groups at the same minute for side-by-side rendering', () => {
    const cards = groupCalendarPosts([
      post('one', 'group-a', '2030-01-01T10:00:00Z'),
      post('two', 'group-b', '2030-01-01T10:00:00Z'),
      post('three', 'group-c', '2030-01-01T10:01:00Z'),
    ]);

    const rows = clusterCalendarCards(cards);
    expect(rows.map((row) => row.map((card) => card.group))).toEqual([
      ['group-a', 'group-b'],
      ['group-c'],
    ]);
  });

  it('sorts unsorted input before clustering equal-minute cards', () => {
    const cards = groupCalendarPosts([
      post('late', 'group-c', '2030-01-01T10:01:00Z'),
      post('first', 'group-a', '2030-01-01T10:00:00Z'),
      post('second', 'group-b', '2030-01-01T10:00:00Z'),
    ]);

    expect(clusterCalendarCards(cards).map((row) => row.map((card) => card.group))).toEqual([
      ['group-a', 'group-b'],
      ['group-c'],
    ]);
  });

  it('uses the most urgent status in a mixed group', () => {
    const scheduled = post('one', 'group-a', '2030-01-01T10:00:00Z', 'QUEUE');
    const published = post('two', 'group-a', '2030-01-01T10:00:00Z', 'PUBLISHED');
    const inReview = post(
      'three',
      'group-a',
      '2030-01-01T10:00:00Z',
      'DRAFT',
      'pending',
      'campaign-1'
    );
    const failed = post('four', 'group-a', '2030-01-01T10:00:00Z', 'ERROR');

    expect(createCalendarCard(published, [published, scheduled]).status).toBe(
      'SCHEDULED'
    );
    expect(createCalendarCard(scheduled, [scheduled, inReview]).status).toBe(
      'IN_REVIEW'
    );
    expect(createCalendarCard(inReview, [inReview, failed]).status).toBe('FAILED');
  });

  it('matches campaign and no-campaign filters', () => {
    const campaignPost = { campaignId: 'campaign-1' } as CalendarPost;
    const uncampaignPost = { campaignId: null } as CalendarPost;

    expect(matchesCampaignFilter(campaignPost, ['campaign-1'])).toBe(true);
    expect(matchesCampaignFilter(campaignPost, ['campaign-2'])).toBe(false);
    expect(matchesCampaignFilter(uncampaignPost, [NO_CAMPAIGN_FILTER])).toBe(true);
    expect(matchesCampaignFilter(campaignPost, [NO_CAMPAIGN_FILTER])).toBe(false);
    expect(matchesCampaignFilter(campaignPost, [])).toBe(true);
  });

  it('covers every public display status', () => {
    expect(calendarPostStatus(post('draft', 'g', '2030-01-01T10:00:00Z', 'DRAFT'))).toBe('DRAFT');
    expect(
      calendarPostStatus(
        post('review', 'g', '2030-01-01T10:00:00Z', 'DRAFT', 'pending', 'campaign-1')
      )
    ).toBe('IN_REVIEW');
    expect(calendarPostStatus(post('queue', 'g', '2030-01-01T10:00:00Z', 'QUEUE'))).toBe('SCHEDULED');
    expect(calendarPostStatus(post('publishing', 'g', '2030-01-01T10:00:00Z', 'PUBLISHING'))).toBe('PUBLISHING');
    expect(calendarPostStatus(post('published', 'g', '2030-01-01T10:00:00Z', 'PUBLISHED'))).toBe('PUBLISHED');
    expect(calendarPostStatus(post('failed', 'g', '2030-01-01T10:00:00Z', 'ERROR'))).toBe('FAILED');
  });

  it('treats a detached draft with a stale approval status as a plain draft', () => {
    const detached = post(
      'detached',
      'g',
      '2030-01-01T10:00:00Z',
      'DRAFT',
      'pending',
      null
    );
    const campaignDraft = post(
      'campaign',
      'g',
      '2030-01-01T10:00:00Z',
      'DRAFT',
      'pending',
      'campaign-1'
    );

    expect(calendarApprovalStatus(detached)).toBeNull();
    expect(calendarApprovalStatus(campaignDraft)).toBe('pending');
    expect(calendarPostStatus(detached)).toBe('DRAFT');
    expect(calendarPostStatus(campaignDraft)).toBe('IN_REVIEW');
  });

  it('schedules future repeats without changing the published original', () => {
    const original = post('repeat', 'g', '2026-12-08T10:00:00Z', 'PUBLISHED');
    original.intervalInDays = 7;
    const future = {
      ...original,
      publishDate: '2026-12-15T10:00:00Z' as unknown as Date,
    };
    const now = new Date('2026-12-10T12:00:00Z');

    expect(calendarPostStatus(future, now)).toBe('SCHEDULED');
    expect(calendarPostStatus(original, now)).toBe('PUBLISHED');
  });

  it('treats a campaign draft without a stored approval status as in review', () => {
    expect(
      calendarPostStatus(
        post('legacy-campaign', 'g', '2030-01-01T10:00:00Z', 'DRAFT', null, 'campaign-1')
      )
    ).toBe('IN_REVIEW');
  });

  it('keeps a standalone draft without a stored approval status as draft', () => {
    expect(
      calendarPostStatus(post('legacy-standalone', 'g', '2030-01-01T10:00:00Z', 'DRAFT'))
    ).toBe('DRAFT');
  });

  it('only infers pending approval for null-status campaign drafts', () => {
    expect(
      calendarApprovalStatus(
        post('legacy-campaign', 'g', '2030-01-01T10:00:00Z', 'DRAFT', null, 'campaign-1')
      )
    ).toBe('pending');
    expect(
      calendarApprovalStatus(
        post('scheduled-campaign', 'g', '2030-01-01T10:00:00Z', 'QUEUE', null, 'campaign-1')
      )
    ).toBeNull();
    expect(
      calendarApprovalStatus(
        post('published-campaign', 'g', '2030-01-01T10:00:00Z', 'PUBLISHED', null, 'campaign-1')
      )
    ).toBeNull();
    expect(
      calendarApprovalStatus(
        post('legacy-standalone', 'g', '2030-01-01T10:00:00Z', 'DRAFT')
      )
    ).toBeNull();
  });
});
