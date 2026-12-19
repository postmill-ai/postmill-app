import { describe, it, expect, vi } from 'vitest';
import { ArgumentsHost, Logger } from '@nestjs/common';
import {
  ProviderVersionRetiredError,
  ProviderKernel,
  ContentPackDailyCapError,
  ProviderUpstreamError,
  SocialCommentAmbiguousError,
  SocialRateLimitError,
} from '@postmill-ai/provider-kernel';
import * as Sentry from '@sentry/nestjs';
import { BadBodyError, RefreshTokenError } from '@postmill-ai/nestjs-libraries/inngest/errors';

vi.mock('@sentry/nestjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
import { ProviderExceptionFilter } from './provider-exception.filter';

/**
 * PROVIDER_VERSIONS.md §14.4 — "A retired-version simulation yields 410/banner,
 * never a silent fallthrough."
 *
 * This exercises the HTTP-status side of the retired path: a typed
 * ProviderVersionRetiredError must be mapped by the global exception filter to
 * HTTP 410 Gone with a body carrying { providerId, version, latestActive } —
 * never swallowed or silently resolved to another version.
 */
describe('ProviderExceptionFilter — retired version → 410', () => {
  const makeHost = () => {
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const response = { status, json };
    const host = {
      switchToHttp: () => ({
        getResponse: () => response,
      }),
    } as unknown as ArgumentsHost;
    return { host, status, json };
  };

  it('maps ProviderVersionRetiredError to HTTP 410 with providerId/version/latestActive', () => {
    const kernel = {
      latestActive: vi
        .fn()
        .mockReturnValue({ manifest: { version: 'v2' } }),
    } as unknown as ProviderKernel;

    const filter = new ProviderExceptionFilter(kernel);
    const { host, status, json } = makeHost();

    const error = new ProviderVersionRetiredError({
      domain: 'ai',
      providerId: 'openai',
      version: 'v1',
    });

    filter.catch(error, host);

    expect(status).toHaveBeenCalledWith(410);
    expect(json).toHaveBeenCalledTimes(1);
    const body = json.mock.calls[0][0];
    expect(body).toMatchObject({
      providerId: 'openai',
      version: 'v1',
      latestActive: 'v2',
    });
  });

  it('returns 410 even when there is no active version to fall back to (no silent fallthrough)', () => {
    const kernel = {
      latestActive: vi.fn().mockReturnValue(undefined),
    } as unknown as ProviderKernel;

    const filter = new ProviderExceptionFilter(kernel);
    const { host, status, json } = makeHost();

    const error = new ProviderVersionRetiredError({
      domain: 'ai',
      providerId: 'openai',
      version: 'v1',
    });

    filter.catch(error, host);

    expect(status).toHaveBeenCalledWith(410);
    const body = json.mock.calls[0][0];
    expect(body).toMatchObject({ providerId: 'openai', version: 'v1' });
    expect(body.latestActive).toBeUndefined();
  });

  it('1.7: maps ContentPackDailyCapError to HTTP 402 with the message', () => {
    const kernel = {
      latestActive: vi.fn(),
    } as unknown as ProviderKernel;

    const filter = new ProviderExceptionFilter(kernel);
    const { host, status, json } = makeHost();

    filter.catch(new ContentPackDailyCapError('Daily cap reached'), host);

    expect(status).toHaveBeenCalledWith(402);
    const body = json.mock.calls[0][0];
    expect(body.message).toBe('Daily cap reached');
  });

  // A revoked/expired provider token is account state the org fixes by
  // reconnecting the channel. 400 keeps the Postmill session logged in, and the
  // Sentry backstop must never see it as an unhandled 500.
  describe('RefreshTokenError → 400 response', () => {
    const filter = () =>
      new ProviderExceptionFilter({
        latestActive: vi.fn(),
      } as unknown as ProviderKernel);

    it('maps a revoked channel token to 400 with a reconnect message and no Sentry capture', () => {
      (Sentry.captureException as any).mockClear();
      const { host, status, json } = makeHost();
      const err = new RefreshTokenError(
        'channel-1',
        '{"error":"invalid_grant"}',
        '{}',
        '',
      );

      filter().catch(err, host);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        statusCode: 400,
        error: 'RefreshTokenError',
        message:
          "The connected channel's authorization expired. Reconnect the channel, then try again.",
      });
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });

    it('keeps a sanitized provider message and redacts token query params', () => {
      const { host, json } = makeHost();

      filter().catch(
        new RefreshTokenError(
          'channel-1',
          '{}',
          '{}',
          'Token rejected: https://auth.example.com/refresh?access_token=secret123&scope=write',
        ),
        host,
      );

      const message = json.mock.calls[0][0].message;
      expect(message).toContain('Token rejected');
      expect(message).toContain('access_token=[REDACTED]');
      expect(message).not.toContain('secret123');
    });
  });

  // Provider rejected the request body (4xx from the platform). This is a
  // user-caused rejection — 422 to the caller, and the Sentry backstop must
  // never see it as an unhandled 500.
  describe('BadBodyError → 422 response', () => {
    const filter = () =>
      new ProviderExceptionFilter({ latestActive: vi.fn() } as unknown as ProviderKernel);

    it('maps a provider rejection to 422 with the sanitized message, never the raw bodies, and no Sentry event', () => {
      (Sentry.captureException as any).mockClear();
      (Sentry.captureMessage as any).mockClear();
      const { host, status, json } = makeHost();
      const err = new BadBodyError(
        'user-1',
        '{"error":"raw upstream body","access_token":"secret"}',
        '{"message":"request body"}',
        'You are not permitted to perform this action',
        403,
      );

      filter().catch(err, host);

      expect(status).toHaveBeenCalledWith(422);
      expect(json).toHaveBeenCalledTimes(1);
      expect(json).toHaveBeenCalledWith({
        statusCode: 422,
        error: 'BadBodyError',
        message: 'You are not permitted to perform this action',
      });
      const serialized = JSON.stringify(json.mock.calls[0][0]);
      expect(serialized).not.toContain('raw upstream body');
      expect(serialized).not.toContain('access_token');
      expect(serialized).not.toContain('request body');
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('does not mirror the provider status (401/402/429 would be misread by the frontend)', () => {
      const { host, status } = makeHost();

      filter().catch(new BadBodyError('x', '{}', '{}', 'Rate limited', 429), host);

      expect(status).toHaveBeenCalledWith(422);
    });

    it('redacts token query params from a provider message that embeds a URL', () => {
      const { host, json } = makeHost();

      filter().catch(
        new BadBodyError(
          'x',
          '{}',
          '{}',
          'Upload failed: https://graph.example.com/v1/me?access_token=EAAB123secret&fields=id',
          400,
        ),
        host,
      );

      const message = json.mock.calls[0][0].message;
      expect(message).toContain('access_token=[REDACTED]');
      expect(message).not.toContain('EAAB123secret');
    });

    it('falls back to a generic message when the provider supplied none', () => {
      const { host, json } = makeHost();

      filter().catch(new BadBodyError('x', '{}', '{}', 'Unknown Error', 400), host);

      expect(json.mock.calls[0][0].message).toContain('rejected the request');
      expect(json.mock.calls[0][0].message).not.toContain('Unknown Error');
    });
  });

  describe('SocialCommentAmbiguousError → 422 response', () => {
    const filter = () =>
      new ProviderExceptionFilter({ latestActive: vi.fn() } as unknown as ProviderKernel);

    it('maps an ambiguous comment write to 422 with check-before-retrying guidance and no Sentry capture', () => {
      (Sentry.captureException as any).mockClear();
      (Sentry.captureMessage as any).mockClear();
      const { host, status, json } = makeHost();

      filter().catch(
        new SocialCommentAmbiguousError(
          'youtube',
          'YouTube may have posted the comment. Check YouTube before retrying.',
          503,
        ),
        host,
      );

      expect(status).toHaveBeenCalledWith(422);
      expect(json).toHaveBeenCalledWith({
        statusCode: 422,
        error: 'SocialCommentAmbiguousError',
        message:
          'YouTube may have posted the comment. Check YouTube before retrying.',
      });
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });
  });

  // A social provider kept throttling after transport retries. This is a
  // deliberate provider refusal, not an app error: 422 (never 429, which the
  // frontend treats as Postmill throttling) with no Sentry capture.
  describe('SocialRateLimitError → 422 response', () => {
    const filter = () =>
      new ProviderExceptionFilter({ latestActive: vi.fn() } as unknown as ProviderKernel);

    it('maps a provider rate limit to 422 with a sanitized message and no Sentry capture', () => {
      (Sentry.captureException as any).mockClear();
      (Sentry.captureMessage as any).mockClear();
      const { host, status, json } = makeHost();

      filter().catch(
        new SocialRateLimitError(
          'reddit',
          429,
          'Reddit is rate-limiting requests: you are doing that too much https://oauth.reddit.com/api/comment?access_token=secret123',
        ),
        host,
      );

      expect(status).toHaveBeenCalledWith(422);
      expect(json).toHaveBeenCalledTimes(1);
      const body = json.mock.calls[0][0];
      expect(body).toMatchObject({
        statusCode: 422,
        error: 'SocialRateLimitError',
      });
      expect(body.message).toContain('Reddit is rate-limiting requests');
      expect(body.message).toContain('access_token=[REDACTED]');
      expect(JSON.stringify(body)).not.toContain('secret123');
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('falls back to a generic rate-limit message when none is supplied', () => {
      const { host, json } = makeHost();

      filter().catch(new SocialRateLimitError('reddit', 429, ''), host);

      expect(json.mock.calls[0][0].message).toContain('rate-limiting requests');
    });
  });

  // Upstream provider failures: 502 + an envelope the UI attributes to the
  // provider. Never the upstream status itself (401 → logout, 429 → Postmill
  // rate-limit toast, 402 → Postmill billing).
  describe('ProviderUpstreamError → 502 envelope', () => {
    const filter = () => new ProviderExceptionFilter({ latestActive: vi.fn() } as unknown as ProviderKernel);

    it('maps a media quota error to 502 with provider, kind and settings link; no Sentry event', () => {
      (Sentry.captureMessage as any).mockClear();
      const { host, status, json } = makeHost();
      const err = new ProviderUpstreamError(
        { domain: 'media', providerId: 'google', providerName: 'Google AI Studio', operation: 'image' },
        'quota',
        'You exceeded your current quota',
        429,
      );

      filter().catch(err, host);

      expect(status).toHaveBeenCalledWith(502);
      expect(json).toHaveBeenCalledWith({
        statusCode: 502,
        error: 'ProviderUpstreamError',
        provider: 'google',
        providerName: 'Google AI Studio',
        domain: 'media',
        operation: 'image',
        kind: 'quota',
        upstreamStatus: 429,
        retryable: false,
        message: "Google AI Studio reports the account's quota or billing limit was reached (HTTP 429): You exceeded your current quota",
        settingsUrl: '/settings/content/ai-media',
      });
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('maps an AI auth error to 502 (never 401) and links to AI settings', () => {
      const { host, status, json } = makeHost();
      filter().catch(
        new ProviderUpstreamError({ domain: 'ai', providerId: 'openai', providerName: 'OpenAI' }, 'auth', 'Incorrect API key', 401),
        host,
      );
      expect(status).toHaveBeenCalledWith(502);
      expect(json.mock.calls[0][0]).toMatchObject({ kind: 'auth', upstreamStatus: 401, settingsUrl: '/settings/ai' });
    });

    it('does not report any upstream kind to Sentry — outages are not application errors', () => {
      const phrases: Record<string, string> = {
        auth: 'rejected the API key',
        quota: "reports the account's quota or billing limit was reached",
        rate_limit: 'is rate-limiting requests',
        invalid_request: 'rejected the request',
        timeout: 'did not answer in time',
        unavailable: 'is unavailable right now',
        unknown: 'returned an error',
      };

      for (const kind of Object.keys(phrases) as (keyof typeof phrases)[]) {
        (Sentry.captureMessage as any).mockClear();
        (Sentry.captureException as any).mockClear();
        const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const { host, status, json } = makeHost();

        filter().catch(
          new ProviderUpstreamError(
            { domain: 'media', providerId: 'runway', providerName: 'Runway', operation: 'video' },
            kind,
            'provider said no',
            503,
          ),
          host,
        );

        expect(Sentry.captureMessage).not.toHaveBeenCalled();
        expect(Sentry.captureException).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain(
          `provider upstream error media/runway ${kind} HTTP 503 (video)`,
        );

        expect(status).toHaveBeenCalledWith(502);
        expect(json).toHaveBeenCalledWith({
          statusCode: 502,
          error: 'ProviderUpstreamError',
          provider: 'runway',
          providerName: 'Runway',
          domain: 'media',
          operation: 'video',
          kind,
          upstreamStatus: 503,
          retryable: kind === 'rate_limit' || kind === 'timeout' || kind === 'unavailable',
          message: `Runway ${phrases[kind]} (HTTP 503): provider said no`,
          settingsUrl: '/settings/content/ai-media',
        });
        warn.mockRestore();
      }
    });

    it('reports an unclassified 4xx (unknown) as a warning per provider and status', () => {
      (Sentry.captureMessage as any).mockClear();
      const { host, status } = makeHost();

      filter().catch(
        new ProviderUpstreamError(
          { domain: 'media', providerId: 'runway', providerName: 'Runway' },
          'unknown',
          'Method Not Allowed',
          405,
        ),
        host,
      );

      expect(status).toHaveBeenCalledWith(502);
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'Runway returned an error (HTTP 405): Method Not Allowed',
        {
          level: 'warning',
          tags: { provider: 'runway', domain: 'media', kind: 'unknown' },
          fingerprint: ['provider-upstream', 'media', 'runway', 'unknown', '405'],
        },
      );
    });

    it('does not report a status-less unknown', () => {
      (Sentry.captureMessage as any).mockClear();
      const { host, status } = makeHost();

      filter().catch(
        new ProviderUpstreamError(
          { domain: 'media', providerId: 'runway', providerName: 'Runway' },
          'unknown',
          'unknown error',
        ),
        host,
      );

      expect(status).toHaveBeenCalledWith(502);
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });
  });
});
