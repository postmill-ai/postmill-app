import { describe, it, expect } from 'vitest';
import { aiErrorMessage, isBudgetRefusal } from './ai-error-message';

// Mirrors useT: the English default passed at the call site wins in tests.
const t = (key: string, fallback?: string) => fallback ?? key;

const BUDGET_COPY =
  "Your organization's AI budget cap has been reached. Adjust it in Settings → AI → LLM Providers.";

describe('aiErrorMessage', () => {
  it('maps the typed budget refusal to friendly copy instead of the reason code', () => {
    expect(
      aiErrorMessage(t, { error: 'BudgetExceeded', message: 'org_budget_exceeded' })
    ).toBe(BUDGET_COPY);
  });

  it('maps a legacy budget refusal that only carries the reason on message', () => {
    expect(aiErrorMessage(t, { message: 'org_budget_exceeded' })).toBe(BUDGET_COPY);
    expect(aiErrorMessage(t, { message: 'provider_budget_exceeded' })).toBe(BUDGET_COPY);
  });

  it('maps a bare reason-code string', () => {
    expect(aiErrorMessage(t, 'org_budget_exceeded')).toBe(BUDGET_COPY);
  });

  it('maps the other typed AI refusals', () => {
    expect(
      aiErrorMessage(t, { error: 'GuardrailViolation', message: 'raw guardrail' })
    ).toBe('This request was blocked by a content policy');
    expect(
      aiErrorMessage(t, { error: 'CapabilityNotAvailable', message: 'raw capability' })
    ).toBe("Image generation isn't available on the current AI provider");
  });

  it('keeps the server message for an unknown failure', () => {
    expect(
      aiErrorMessage(t, { error: 'SomethingElse', message: 'a very specific failure' })
    ).toBe('a very specific failure');
    expect(aiErrorMessage(t, 'just a string')).toBe('just a string');
  });

  it('uses the caller fallback when the body carries no message', () => {
    expect(aiErrorMessage(t, { foo: 'bar' })).toBe('An AI error occurred');
    expect(
      aiErrorMessage(t, {}, 'failed_to_generate_alt_text', 'Failed to generate alt text')
    ).toBe('Failed to generate alt text');
  });

  it("returns the provider's own message for an upstream failure", () => {
    expect(
      aiErrorMessage(t, {
        error: 'ProviderUpstreamError',
        provider: 'openai',
        providerName: 'OpenAI',
        kind: 'quota',
        message: 'OpenAI reports the quota was reached',
      })
    ).toBe('OpenAI reports the quota was reached');
  });

  it('joins validation-style message arrays', () => {
    expect(aiErrorMessage(t, { message: ['a', 'b'] })).toBe('a, b');
  });
});

describe('isBudgetRefusal', () => {
  it('recognises the typed and reason-code budget refusals', () => {
    expect(isBudgetRefusal({ error: 'BudgetExceeded', message: 'x' })).toBe(true);
    expect(isBudgetRefusal({ message: 'org_budget_exceeded' })).toBe(true);
    expect(isBudgetRefusal({ message: 'provider_budget_exceeded' })).toBe(true);
  });

  it('does not classify throttling or empty bodies as budget refusals', () => {
    expect(isBudgetRefusal({ statusCode: 429, message: 'ThrottlerException' })).toBe(false);
    expect(isBudgetRefusal({ error: 'SomethingElse', message: 'rate limited' })).toBe(false);
    expect(isBudgetRefusal(null)).toBe(false);
    expect(isBudgetRefusal('org_budget_exceeded')).toBe(false);
    expect(isBudgetRefusal({})).toBe(false);
  });
});
