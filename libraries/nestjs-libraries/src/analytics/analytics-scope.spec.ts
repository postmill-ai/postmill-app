import { describe, expect, it } from 'vitest';
import { campaignChannelFilter } from './analytics-scope';

describe('campaignChannelFilter (KAN-1143)', () => {
  it('returns undefined when the caller omitted the filter', () => {
    expect(campaignChannelFilter([], [])).toBeUndefined();
  });

  it('returns the resolved channels when the filter matched some', () => {
    expect(campaignChannelFilter(['i1', 'stale'], ['i1'])).toEqual(['i1']);
  });

  it('returns [] (match nothing) when the caller supplied ids that resolved to none', () => {
    expect(campaignChannelFilter(['stale'], [])).toEqual([]);
  });
});
