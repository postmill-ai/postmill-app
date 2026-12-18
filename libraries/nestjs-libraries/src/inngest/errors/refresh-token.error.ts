import { NonRetriableError } from 'inngest';

/**
 * Error thrown when a provider access token needs to be refreshed.
 *
 * Auth failures are channel-scoped: retrying the same step with the same dead
 * token can only fail again, so this stops Inngest retries immediately. The
 * publish pipeline catches it, attempts the token refresh itself, and retries
 * the post only when the refresh produced a new token. A failed refresh marks
 * the channel for reconnect instead of retrying the post.
 */
export class RefreshTokenError extends NonRetriableError {
  constructor(
    public identifier: string,
    public json: string,
    public body: BodyInit,
    message = ''
  ) {
    super(message);
    this.name = 'RefreshTokenError';
  }
}
