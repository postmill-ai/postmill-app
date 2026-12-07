import { beforeEach, describe, expect, it } from 'vitest';
import { convertTimeFormatBasedOnLocality } from './time-format';

describe('convertTimeFormatBasedOnLocality', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it.each([
    [0, '12:00 AM'],
    [1, '1:00 AM'],
    [9, '9:00 AM'],
    [12, '12:00 PM'],
    [13, '1:00 PM'],
    [23, '11:00 PM'],
  ])('formats hour %i correctly in US time', (hour, expected) => {
    window.localStorage.setItem('isUS', 'US');

    expect(convertTimeFormatBasedOnLocality(hour)).toBe(expected);
  });

  it.each([
    [0, '0:00'],
    [9, '9:00'],
    [12, '12:00'],
    [23, '23:00'],
  ])('formats hour %i correctly in 24-hour time', (hour, expected) => {
    window.localStorage.setItem('isUS', 'GLOBAL');

    expect(convertTimeFormatBasedOnLocality(hour)).toBe(expected);
  });
});
