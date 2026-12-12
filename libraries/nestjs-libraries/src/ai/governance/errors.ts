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

/**
 * Permanent AI configuration/resolution failure: the tenant has no active AI
 * provider, the pinned adapter is not registered, or the provider's required
 * credentials are missing. Re-resolving cannot change any of these, so the
 * resolution retry loop must surface them immediately instead of sleeping.
 */
export class AiConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiConfigurationError';
  }
}
