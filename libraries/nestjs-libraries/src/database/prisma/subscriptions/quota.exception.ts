import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * A paid-quota admission was refused after the authoritative re-check.
 *
 * Controllers normally reject an over-cap request in the entitlement guard, but
 * quota admission also happens inside repository transactions (seats, channels,
 * video exports) where the check can only be decided after taking the per-org
 * lock. Throwing the same shape as the guard's `SubscriptionException` keeps
 * the client contract identical: HTTP 402 with `{ section, action }`, mapped to
 * the standard upgrade message by `SubscriptionExceptionFilter`.
 */
export class QuotaExceededException extends HttpException {
  constructor(
    public readonly section: string,
    public readonly action = 'create'
  ) {
    super({ section, action }, HttpStatus.PAYMENT_REQUIRED);
  }
}
