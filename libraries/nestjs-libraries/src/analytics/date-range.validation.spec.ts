import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { clampWindowToCap, validateWindowCap } from './date-range.validation';

describe('clampWindowToCap', () => {
  it('leaves a window within the cap unchanged', () => {
    expect(clampWindowToCap('2024-01-01', '2024-01-31')).toEqual({
      from: '2024-01-01',
      to: '2024-01-31',
    });
  });

  it('moves an excessive start forward to the most recent capped window', () => {
    expect(clampWindowToCap('1900-01-01', '2024-01-01')).toEqual({
      from: '2022-11-27',
      to: '2024-01-01',
    });
  });

  it('leaves empty or invalid dates untouched', () => {
    expect(clampWindowToCap('', '2024-01-01')).toEqual({ from: '', to: '2024-01-01' });
    expect(clampWindowToCap('garbage', '2024-01-01')).toEqual({
      from: 'garbage',
      to: '2024-01-01',
    });
  });
});

describe('validateWindowCap', () => {
  it('still rejects an excessive caller-supplied window', () => {
    expect(() => validateWindowCap('2020-01-01', '2024-01-01')).toThrow(
      BadRequestException,
    );
  });

  it('accepts a window exactly at the cap', () => {
    expect(() => validateWindowCap('2022-11-27', '2024-01-01')).not.toThrow();
  });
});
