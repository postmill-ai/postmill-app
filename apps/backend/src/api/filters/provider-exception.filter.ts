import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpStatus,
  Inject,
  Logger,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { Response } from 'express';
import {
  ProviderKernel,
  ProviderCredentialError,
  ProviderManifestError,
  ProviderNotFoundError,
  ProviderVersionDeprecatedForWriteError,
  ProviderVersionRetiredError,
  ContentPackDailyCapError,
  ProviderUpstreamError,
  SocialCommentAmbiguousError,
  SocialRateLimitError,
  redactError,
} from '@postmill-ai/provider-kernel';
import { PROVIDER_KERNEL } from '@postmill-ai/nestjs-libraries/providers/providers.module';
import { BadBodyError, RefreshTokenError } from '@postmill-ai/nestjs-libraries/inngest/errors';

// Where the org fixes a provider's key / plan, by kernel domain.
const SETTINGS_URL_BY_DOMAIN: Record<string, string> = {
  ai: '/settings/ai',
  media: '/settings/content/ai-media',
  social: '/settings/channels',
  shortlink: '/settings/shortlinks',
  storage: '/settings/storage',
};

// A provider's access token expired or was revoked. The org has to reconnect
// the channel; this is account state, not an app bug. Never 401: the frontend
// treats 401 as the Postmill session logout, not "reconnect this channel".
const REFRESH_TOKEN_FALLBACK_MESSAGE =
  "The connected channel's authorization expired. Reconnect the channel, then try again.";

function sanitizeRefreshTokenMessage(message: string): string {
  const cleaned = (message || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === 'Unknown Error') {
    return REFRESH_TOKEN_FALLBACK_MESSAGE;
  }
  return redactError(cleaned, 500);
}

// A provider's rejection is user-caused (bad content, missing permission on the
// connected account), so it must never reach Sentry as an unhandled error. The
// provider message is already the human-readable one selected by
// `handleErrors`; never echo `BadBodyError.json` (raw upstream response) or
// `body` (the outbound request) into the response.
const BAD_BODY_FALLBACK_MESSAGE =
  "The connected channel rejected the request. Check the content and the channel's permissions, then try again.";

function sanitizeBadBodyMessage(message: string): string {
  const cleaned = (message || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === 'Unknown Error') {
    return BAD_BODY_FALLBACK_MESSAGE;
  }
  return redactError(cleaned, 500);
}

const AMBIGUOUS_COMMENT_FALLBACK_MESSAGE =
  'The channel may have posted the reply, but the response could not be confirmed. Check the channel before trying again.';

function sanitizeAmbiguousCommentMessage(message: string): string {
  const cleaned = (message || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === 'Unknown Error') {
    return AMBIGUOUS_COMMENT_FALLBACK_MESSAGE;
  }
  return redactError(cleaned, 500);
}

const RATE_LIMIT_FALLBACK_MESSAGE =
  'The connected channel is rate-limiting requests. Wait a moment, then try again.';

function sanitizeRateLimitMessage(message: string): string {
  const cleaned = (message || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === 'Unknown Error') {
    return RATE_LIMIT_FALLBACK_MESSAGE;
  }
  return redactError(cleaned, 500);
}

@Catch(
  BadBodyError,
  RefreshTokenError,
  SocialCommentAmbiguousError,
  SocialRateLimitError,
  ProviderUpstreamError,
  ProviderVersionRetiredError,
  ProviderVersionDeprecatedForWriteError,
  ProviderNotFoundError,
  ProviderCredentialError,
  ProviderManifestError,
  ContentPackDailyCapError,
)
export class ProviderExceptionFilter implements ExceptionFilter {
  private readonly _logger = new Logger(ProviderExceptionFilter.name);

  constructor(
    @Inject(PROVIDER_KERNEL) private readonly _kernel: ProviderKernel,
  ) {}

  catch(exception: Error, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    if (exception instanceof ProviderUpstreamError) {
      this._upstream(exception, response);
      return;
    }

    if (exception instanceof RefreshTokenError) {
      this._refreshToken(exception, response);
      return;
    }

    if (exception instanceof SocialCommentAmbiguousError) {
      this._ambiguousComment(exception, response);
      return;
    }

    if (exception instanceof BadBodyError) {
      this._badBody(exception, response);
      return;
    }

    if (exception instanceof SocialRateLimitError) {
      this._rateLimit(exception, response);
      return;
    }

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    const body: Record<string, unknown> = {
      message: exception.message,
      providerId: (exception as any).ctx?.providerId,
      version: (exception as any).ctx?.version,
    };

    if (exception instanceof ProviderVersionRetiredError) {
      status = HttpStatus.GONE;
      const latest = this._kernel.latestActive(
        (exception as ProviderVersionRetiredError).ctx.domain as any,
        (exception as ProviderVersionRetiredError).ctx.providerId,
      );
      if (latest) {
        body.latestActive = latest.manifest.version;
      }
    } else if (
      exception instanceof ProviderVersionDeprecatedForWriteError ||
      exception instanceof ProviderCredentialError
    ) {
      status = HttpStatus.BAD_REQUEST;
    } else if (exception instanceof ProviderNotFoundError) {
      status = HttpStatus.NOT_FOUND;
    } else if (exception instanceof ContentPackDailyCapError) {
      // 1.7: a content pack's daily quota/rate limit → 402 Payment Required so
      // the UI shows a clear "limit reached" instead of a generic 500.
      status = HttpStatus.PAYMENT_REQUIRED;
    }

    response.status(status).json(body);
  }

  // The connected channel's token no longer works (revoked, or expired without
  // a refresh). 400 with a reconnect message so the user knows what to do; the
  // raw provider body/request are never echoed, and the Sentry backstop must
  // not see this account-state failure as an unhandled 500.
  private _refreshToken(exception: RefreshTokenError, response: Response) {
    response.status(HttpStatus.BAD_REQUEST).json({
      statusCode: HttpStatus.BAD_REQUEST,
      error: 'RefreshTokenError',
      message: sanitizeRefreshTokenMessage(exception.message),
    });
  }

  // A provider rejected the request body (4xx from the platform: content
  // invalid, permission missing on the connected account). 422 is a 4xx the
  // frontend leaves alone, and it keeps this out of the Sentry backstop —
  // these are user errors, not app bugs.
  private _badBody(exception: BadBodyError, response: Response) {
    response.status(HttpStatus.UNPROCESSABLE_ENTITY).json({
      statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
      error: 'BadBodyError',
      message: sanitizeBadBodyMessage(exception.message),
    });
  }

  // The comment write may have reached the provider but its outcome is
  // unknown. 422 with check-before-retrying guidance keeps this a user-facing
  // refusal (not a 500/Sentry app error) and matches the message the
  // comment-reply idempotency layer replays for same-key retries.
  private _ambiguousComment(
    exception: SocialCommentAmbiguousError,
    response: Response
  ) {
    response.status(HttpStatus.UNPROCESSABLE_ENTITY).json({
      statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
      error: 'SocialCommentAmbiguousError',
      message: sanitizeAmbiguousCommentMessage(exception.message),
    });
  }

  // A provider kept throttling after transport retries. 422 (not 429) keeps
  // the frontend from misattributing it to Postmill's own request throttler,
  // and matching it here keeps the deliberate provider refusal out of Sentry.
  private _rateLimit(exception: SocialRateLimitError, response: Response) {
    response.status(HttpStatus.UNPROCESSABLE_ENTITY).json({
      statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
      error: 'SocialRateLimitError',
      message: sanitizeRateLimitMessage(exception.message),
    });
  }

  // An upstream provider (the org's OpenAI / Google / Runway … account) said
  // no. 502 Bad Gateway: honest about where it failed, and a status the
  // frontend's global handlers leave alone (401 → logout, 402 → Postmill
  // billing, 429 → Postmill rate limit would all misattribute it). The
  // envelope lets the UI name the provider.
  private _upstream(exception: ProviderUpstreamError, response: Response) {
    const { ctx, kind, upstreamStatus, retryable, message } = exception;
    this._logger.warn(
      `provider upstream error ${ctx.domain}/${ctx.providerId} ${kind}` +
        `${upstreamStatus ? ` HTTP ${upstreamStatus}` : ''}` +
        `${ctx.operation ? ` (${ctx.operation})` : ''}: ${exception.detail}`,
    );
    // Third-party outages and breaker-open states are not application errors:
    // they are operational signal, tracked by the provider health service and
    // the warning above. Reporting them creates Sentry issues that reopen on
    // every outage and need no code change to close. Keep them out of Sentry.
    // An unclassified 4xx is different: the provider rejected the request
    // Postmill built (wrong method, retired endpoint, oversized header), so
    // report it as our bug.
    if (kind === 'unknown' && upstreamStatus !== undefined && upstreamStatus >= 400 && upstreamStatus < 500) {
      Sentry.captureMessage(message, {
        level: 'warning',
        tags: { provider: ctx.providerId, domain: ctx.domain, kind },
        fingerprint: ['provider-upstream', ctx.domain, ctx.providerId, kind, String(upstreamStatus)],
      });
    }
    response.status(HttpStatus.BAD_GATEWAY).json({
      statusCode: HttpStatus.BAD_GATEWAY,
      error: 'ProviderUpstreamError',
      provider: ctx.providerId,
      providerName: ctx.providerName,
      domain: ctx.domain,
      operation: ctx.operation,
      kind,
      upstreamStatus,
      retryable,
      message,
      settingsUrl: SETTINGS_URL_BY_DOMAIN[ctx.domain] || '/settings',
    });
  }
}
