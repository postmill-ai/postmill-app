import { ForbiddenException, Logger } from '@nestjs/common';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { Request } from 'express';

import { assertTrustedAuthOrigin } from './auth.origin';

const ORIGINAL_ENV = { ...process.env };

const request = (headers: Record<string, string> = {}): Request =>
  ({ headers } as unknown as Request);

describe('assertTrustedAuthOrigin', () => {
  beforeEach(() => {
    process.env.FRONTEND_URL = 'https://app.example.com';
    delete process.env.MAIN_URL;
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
  });

  it('allows a trusted frontend Origin', () => {
    expect(() =>
      assertTrustedAuthOrigin(
        request({
          origin: 'https://app.example.com',
          'content-type': 'application/x-www-form-urlencoded',
        })
      )
    ).not.toThrow();
  });

  it('allows a trusted MAIN_URL Origin', () => {
    process.env.MAIN_URL = 'https://main.example.com';
    expect(() =>
      assertTrustedAuthOrigin(request({ origin: 'https://main.example.com' }))
    ).not.toThrow();
  });

  it('falls back to a trusted Referer when Origin is absent', () => {
    expect(() =>
      assertTrustedAuthOrigin(
        request({ referer: 'https://app.example.com/auth/login' })
      )
    ).not.toThrow();
  });

  it('refuses an untrusted cross-site Origin', () => {
    expect(() =>
      assertTrustedAuthOrigin(
        request({
          origin: 'https://attacker.example',
          'content-type': 'application/x-www-form-urlencoded',
        })
      )
    ).toThrow(ForbiddenException);
  });

  it('refuses an untrusted Origin even for JSON', () => {
    expect(() =>
      assertTrustedAuthOrigin(
        request({
          origin: 'https://attacker.example',
          'content-type': 'application/json',
        })
      )
    ).toThrow(ForbiddenException);
  });

  it('refuses an opaque (null) Origin', () => {
    expect(() =>
      assertTrustedAuthOrigin(
        request({
          origin: 'null',
          'content-type': 'application/x-www-form-urlencoded',
        })
      )
    ).toThrow(ForbiddenException);
  });

  it('refuses a cross-site Referer when Origin is absent', () => {
    expect(() =>
      assertTrustedAuthOrigin(
        request({ referer: 'https://attacker.example/attack.html' })
      )
    ).toThrow(ForbiddenException);
  });

  it('refuses cross-site fetch metadata when no Origin/Referer is present', () => {
    expect(() =>
      assertTrustedAuthOrigin(
        request({ 'sec-fetch-site': 'cross-site' })
      )
    ).toThrow(ForbiddenException);
    expect(() =>
      assertTrustedAuthOrigin(request({ 'sec-fetch-site': 'same-site' }))
    ).toThrow(ForbiddenException);
  });

  it('allows same-origin fetch metadata', () => {
    expect(() =>
      assertTrustedAuthOrigin(request({ 'sec-fetch-site': 'same-origin' }))
    ).not.toThrow();
  });

  it('refuses a form post with no browser source metadata', () => {
    expect(() =>
      assertTrustedAuthOrigin(
        request({ 'content-type': 'application/x-www-form-urlencoded' })
      )
    ).toThrow(ForbiddenException);
    expect(() =>
      assertTrustedAuthOrigin(request({ 'content-type': 'multipart/form-data; boundary=x' }))
    ).toThrow(ForbiddenException);
  });

  it('keeps non-browser JSON clients working without fetch metadata', () => {
    expect(() =>
      assertTrustedAuthOrigin(
        request({ 'content-type': 'application/json' })
      )
    ).not.toThrow();
    expect(() =>
      assertTrustedAuthOrigin(
        request({ 'content-type': 'application/json; charset=utf-8' })
      )
    ).not.toThrow();
  });

  it('allows header-less requests (non-browser callers and unit tests)', () => {
    expect(() => assertTrustedAuthOrigin(request())).not.toThrow();
    expect(() => assertTrustedAuthOrigin({} as Request)).not.toThrow();
  });

  it('does not trust a malformed FRONTEND_URL', () => {
    process.env.FRONTEND_URL = 'not a url';
    expect(() =>
      assertTrustedAuthOrigin(request({ origin: 'https://app.example.com' }))
    ).toThrow(ForbiddenException);
  });

  it('logs the rejected origin next to the expected origins', () => {
    process.env.MAIN_URL = 'https://main.example.com';
    expect(() =>
      assertTrustedAuthOrigin(
        request({
          origin: 'https://attacker.example',
          'content-type': 'application/x-www-form-urlencoded',
        })
      )
    ).toThrow(ForbiddenException);

    const warn = vi.mocked(Logger.warn);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = warn.mock.calls[0].join(' ');
    expect(line).toContain('https://attacker.example');
    expect(line).toContain('https://app.example.com');
    expect(line).toContain('https://main.example.com');
  });

  it('logs a rejected Referer origin next to the expected origins', () => {
    expect(() =>
      assertTrustedAuthOrigin(
        request({ referer: 'https://attacker.example/attack.html' })
      )
    ).toThrow(ForbiddenException);

    const line = vi.mocked(Logger.warn).mock.calls[0].join(' ');
    expect(line).toContain('https://attacker.example');
    expect(line).toContain('https://app.example.com');
  });
});
