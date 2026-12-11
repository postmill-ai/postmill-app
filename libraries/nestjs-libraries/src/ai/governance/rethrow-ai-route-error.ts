import { HttpException, HttpStatus } from '@nestjs/common';
import {
  AiNotConfiguredError,
  BudgetExceeded,
  CapabilityNotAvailable,
  GuardrailViolation,
} from './errors';
import { rethrowProviderError } from './rethrow-provider-error';

/**
 * Shared catch-all for user-facing AI routes.
 *
 * Deliberate outcomes must keep their own status: a 400 from the service stays
 * a 400, an AI-not-configured org gets the "configure AI" message instead of a
 * mystery 500, an exhausted budget answers 429 in the envelope the frontend
 * keys on, and a guardrail block is a 403. Only genuine failures fall through
 * to 500 — and those carry `cause` so Sentry can show the root cause instead of
 * the friendly "temporarily unavailable" wrapper.
 */
export function rethrowAiRouteError(
  err: unknown,
  unavailableMessage: string,
): never {
  // A deliberate 4xx/5xx from the service (BadRequestException, etc.) is
  // already the right answer.
  if (err instanceof HttpException) throw err;

  // The org's provider said no — the global filter answers 502 with the
  // provider named; Postmill did not break.
  rethrowProviderError(err);

  if (err instanceof AiNotConfiguredError) {
    throw new HttpException(err.message, HttpStatus.UNPROCESSABLE_ENTITY);
  }

  if (err instanceof BudgetExceeded) {
    // Same envelope as /copilot/chat so ai-error-display recognises it.
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        error: 'BudgetExceeded',
        message: err.message,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  if (err instanceof GuardrailViolation) {
    throw new HttpException(
      {
        statusCode: HttpStatus.FORBIDDEN,
        error: 'GuardrailViolation',
        message: err.message,
      },
      HttpStatus.FORBIDDEN,
    );
  }

  if (err instanceof CapabilityNotAvailable) {
    // Keep in step with the media-operation mapping in ai-user.controller.
    throw new HttpException(err.message, HttpStatus.SERVICE_UNAVAILABLE);
  }

  throw new HttpException(unavailableMessage, HttpStatus.INTERNAL_SERVER_ERROR, {
    cause: err instanceof Error ? err : new Error(String(err)),
  });
}
