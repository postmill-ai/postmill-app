/**
 * Why a dynamically dispatched provider tool call (`POST /integrations/function`)
 * failed. The frontend channel pickers use `reason` to decide what to render:
 * a retry action for transient/provider failures and a reconnect action when
 * the channel credential is no longer valid.
 */
export type ToolCallErrorReason = 'auth' | 'rate_limit' | 'provider' | 'unknown';

export interface ToolCallErrorOptions {
  /** Provider identifier, e.g. `slack`. */
  provider: string;
  /** Human-readable provider name, e.g. `Slack`. */
  providerName: string;
  /** Whether retrying the same call can plausibly succeed. */
  retryable: boolean;
  /** Provider's own error code, when it exposed one (e.g. `missing_scope`). */
  providerCode?: string;
}

/**
 * Typed failure raised by `IntegrationManager.callTool`. The HTTP filter maps it
 * to a structured body the client parses into `IntegrationFunctionError`.
 */
export class ToolCallError extends Error {
  readonly reason: ToolCallErrorReason;
  readonly provider: string;
  readonly providerName: string;
  readonly retryable: boolean;
  readonly providerCode?: string;

  constructor(
    reason: ToolCallErrorReason,
    message: string,
    options: ToolCallErrorOptions
  ) {
    super(message);
    this.name = 'ToolCallError';
    this.reason = reason;
    this.provider = options.provider;
    this.providerName = options.providerName;
    this.retryable = options.retryable;
    this.providerCode = options.providerCode;
  }

  get reconnect(): boolean {
    return this.reason === 'auth';
  }
}
