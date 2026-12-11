export const AI_NOT_CONFIGURED_MESSAGE =
  'AI is not configured for this organization. Go to Settings → AI to configure a provider.';

/**
 * No active AI provider (or missing credentials) for the org. Routes map this
 * to 422 with the settings message instead of a generic 500.
 */
export class AiNotConfiguredError extends Error {
  constructor(message: string = AI_NOT_CONFIGURED_MESSAGE) {
    super(message);
    this.name = 'AiNotConfiguredError';
  }
}

export class BudgetExceeded extends Error {
  constructor(
    message: string,
    public readonly scope: string,
    public readonly organizationId?: string,
  ) {
    super(message);
    this.name = 'BudgetExceeded';
  }
}

export class GuardrailViolation extends Error {
  constructor(
    message: string,
    public readonly policy: string,
    public readonly action: 'block' | 'redact' | 'warn',
  ) {
    super(message);
    this.name = 'GuardrailViolation';
  }
}

export class CapabilityNotAvailable extends Error {
  constructor(
    message: string,
    public readonly capability: string,
  ) {
    super(message);
    this.name = 'CapabilityNotAvailable';
  }
}
