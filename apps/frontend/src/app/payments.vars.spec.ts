import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { paymentsVariables } from './payments.vars';

const savedEnv = { ...process.env };

beforeEach(() => {
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
});

afterEach(() => {
  process.env = { ...savedEnv };
});

describe('paymentsVariables', () => {
  it('trims the billing contact email', () => {
    process.env.BILLING_CONTACT_EMAIL = ' billing@example.test ';

    const vars = paymentsVariables();

    expect(vars.billingContactEmail).toBe('billing@example.test');
  });

  it('returns an empty billing contact email when the variable is unset', () => {
    delete process.env.BILLING_CONTACT_EMAIL;

    const vars = paymentsVariables();

    expect(vars.billingContactEmail).toBe('');
  });

  it('returns an empty billing contact email when the variable is only whitespace', () => {
    process.env.BILLING_CONTACT_EMAIL = '   ';

    const vars = paymentsVariables();

    expect(vars.billingContactEmail).toBe('');
  });
});
