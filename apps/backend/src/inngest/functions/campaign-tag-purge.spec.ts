import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { createFunction: vi.fn() },
}));

import { getPurgeDays } from './campaign-tag-purge';

describe('getPurgeDays', () => {
  afterEach(() => {
    delete process.env.CAMPAIGN_PURGE_DAYS;
  });

  it('defaults to 30 days when unset', () => {
    expect(getPurgeDays()).toBe(30);
  });

  it('preserves a fractional purge window instead of truncating it', () => {
    process.env.CAMPAIGN_PURGE_DAYS = '1.9';

    expect(getPurgeDays()).toBe(1.9);
  });

  it.each(['0', '-1', 'abc', 'Infinity', '1e20'])(
    'falls back to 30 days for an unusable purge window "%s"',
    (raw) => {
      process.env.CAMPAIGN_PURGE_DAYS = raw;

      expect(getPurgeDays()).toBe(30);
    }
  );
});
