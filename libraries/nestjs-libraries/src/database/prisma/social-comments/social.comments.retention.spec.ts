import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_COMMENT_RETENTION_DAYS,
  getCommentRetentionCutoff,
  getCommentRetentionDays,
} from './social.comments.retention';

describe('comment retention', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.SOCIAL_COMMENT_RETENTION_DAYS;
  });

  it('defaults to 90 days', () => {
    expect(getCommentRetentionDays()).toBe(DEFAULT_COMMENT_RETENTION_DAYS);
  });

  it('honours an env override', () => {
    process.env.SOCIAL_COMMENT_RETENTION_DAYS = '7';

    expect(getCommentRetentionDays()).toBe(7);
  });

  it.each(['0', '-1', 'abc', 'Infinity'])(
    'falls back to the default for an unusable window "%s"',
    (raw) => {
      process.env.SOCIAL_COMMENT_RETENTION_DAYS = raw;

      expect(getCommentRetentionDays()).toBe(DEFAULT_COMMENT_RETENTION_DAYS);
    },
  );

  it('never puts the cutoff inside a sub-day window', () => {
    const now = new Date('2026-12-12T12:00:00.000Z');
    process.env.SOCIAL_COMMENT_RETENTION_DAYS = '0.5';

    expect(getCommentRetentionCutoff(now).getTime()).toBeLessThanOrEqual(
      now.getTime() - 12 * 60 * 60 * 1000,
    );
  });

  it('subtracts the window in hours from the supplied clock', () => {
    vi.useFakeTimers({ now: new Date('2026-12-12T12:00:00.000Z') });
    process.env.SOCIAL_COMMENT_RETENTION_DAYS = '7';

    expect(getCommentRetentionCutoff().toISOString()).toBe(
      '2026-12-05T12:00:00.000Z',
    );
  });
});
