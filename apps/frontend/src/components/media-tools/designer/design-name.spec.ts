import dayjs from 'dayjs';
import { describe, expect, it } from 'vitest';
import { defaultDesignName } from './design-name';

describe('defaultDesignName', () => {
  it('combines the selected format with the local calendar date', () => {
    expect(defaultDesignName('Instagram Post', dayjs('2026-11-18T23:30:00')))
      .toBe('Instagram Post · Nov 18');
  });

  it('handles custom formats and surrounding whitespace', () => {
    expect(defaultDesignName('', dayjs('2026-12-07'))).toBe('Custom size · Dec 7');
    expect(defaultDesignName('  Video  ', dayjs('2026-12-07'))).toBe('Video · Dec 7');
  });
});
