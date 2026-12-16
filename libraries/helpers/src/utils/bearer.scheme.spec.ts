import { describe, it, expect } from 'vitest';
import { stripBearerScheme } from './bearer.scheme';

describe('stripBearerScheme', () => {
  it('strips the Bearer scheme in any case (RFC 7235 schemes are case-insensitive)', () => {
    expect(stripBearerScheme('Bearer pos_abc')).toBe('pos_abc');
    expect(stripBearerScheme('bearer pos_abc')).toBe('pos_abc');
    expect(stripBearerScheme('BEARER pos_abc')).toBe('pos_abc');
    expect(stripBearerScheme('BeArEr pos_abc')).toBe('pos_abc');
  });

  it('accepts spaces and tabs as the scheme delimiter', () => {
    expect(stripBearerScheme('Bearer  pos_abc')).toBe('pos_abc');
    expect(stripBearerScheme('Bearer\tpos_abc')).toBe('pos_abc');
  });

  it('trims surrounding whitespace from the credential', () => {
    expect(stripBearerScheme('  Bearer pos_abc  ')).toBe('pos_abc');
    expect(stripBearerScheme('  pos_abc  ')).toBe('pos_abc');
  });

  it('returns the raw credential unchanged when no scheme is present', () => {
    expect(stripBearerScheme('pos_abc')).toBe('pos_abc');
    expect(stripBearerScheme('pm_live_abc')).toBe('pm_live_abc');
  });

  it('only strips a scheme followed by whitespace', () => {
    expect(stripBearerScheme('Bearerpos_abc')).toBe('Bearerpos_abc');
    expect(stripBearerScheme('Basic pos_abc')).toBe('Basic pos_abc');
  });

  it('returns an empty string for a missing header', () => {
    expect(stripBearerScheme(undefined)).toBe('');
    expect(stripBearerScheme(null)).toBe('');
    expect(stripBearerScheme('')).toBe('');
    expect(stripBearerScheme('Bearer ')).toBe('');
  });
});
