import { describe, it, expect } from 'vitest';
import i18next from '@postmill-ai/react/translation/i18next';
import { readErrorEnvelope, readErrorMessage } from './read-error-message';

const res = (body: unknown, status?: number) =>
  ({ status, json: () => Promise.resolve(body) }) as unknown as Response;

const badJsonRes = () =>
  ({ json: () => Promise.reject(new Error('not json')) }) as unknown as Response;

const rateLimitedCopy = () =>
  i18next.t(
    'rate_limited',
    'Too many requests. Please slow down and try again in a moment.'
  );

describe('readErrorMessage', () => {
  it('prefers the 409 { error } envelope', async () => {
    await expect(
      readErrorMessage(
        res({ error: 'No default configured for image-slide', category: 'image-slide' }),
        'fallback'
      )
    ).resolves.toBe('No default configured for image-slide');
  });

  it('reads a string message (400/402 Nest shape)', async () => {
    await expect(
      readErrorMessage(res({ message: 'Budget exceeded', statusCode: 402 }), 'fallback')
    ).resolves.toBe('Budget exceeded');
  });

  it('joins a validation-pipe message array', async () => {
    await expect(
      readErrorMessage(
        res({ message: ['prompt must be a string', 'prompt should not be empty'], statusCode: 400 }),
        'fallback'
      )
    ).resolves.toBe('prompt must be a string prompt should not be empty');
  });

  it('prefers error over message when both are present', async () => {
    await expect(
      readErrorMessage(res({ error: 'real reason', message: 'Conflict' }), 'fallback')
    ).resolves.toBe('real reason');
  });

  it('prefers a specific message over a generic HTTP reason phrase', async () => {
    // Nest's standard error body: { message: <specific>, error: <reason phrase> }.
    await expect(
      readErrorMessage(
        res({
          message: 'Model "acme/slow-video" is not allowed',
          error: 'Bad Request',
          statusCode: 400,
        }),
        'fallback'
      )
    ).resolves.toBe('Model "acme/slow-video" is not allowed');
  });

  it('maps the framework throttler body to the localized rate-limit notice', async () => {
    const expected = rateLimitedCopy();
    const throttled = await readErrorMessage(
      res(
        { statusCode: 429, message: 'ThrottlerException: Too Many Requests' },
        429
      ),
      'fallback'
    );
    expect(throttled).not.toContain('ThrottlerException');
    expect(throttled).toBe(expected);

    const plain = await readErrorMessage(
      res({ statusCode: 429, message: 'Too Many Requests' }, 429),
      'fallback'
    );
    expect(plain).toBe(expected);
  });

  it('reads the throttled status from the body when the Response status is absent', async () => {
    const message = await readErrorMessage(
      res({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' }),
      'fallback'
    );
    expect(message).not.toContain('ThrottlerException');
    expect(message).toBe(rateLimitedCopy());
  });

  it('matches a framework throttler reason with surrounding whitespace', async () => {
    const message = await readErrorMessage(
      res({ statusCode: 429, message: '  ThrottlerException: Too Many Requests  ' }, 429),
      'fallback'
    );
    expect(message).not.toContain('ThrottlerException');
    expect(message).toBe(rateLimitedCopy());
  });

  it('maps an error-only throttler envelope to the localized notice', async () => {
    const message = await readErrorMessage(
      res({ statusCode: 429, error: 'ThrottlerException: Too Many Requests' }, 429),
      'fallback'
    );
    expect(message).not.toContain('ThrottlerException');
    expect(message).toBe(rateLimitedCopy());
  });

  it('keeps a specific 429 reason instead of the generic notice', async () => {
    await expect(
      readErrorMessage(
        res({ statusCode: 429, message: 'Image provider is rate limited' }, 429),
        'fallback'
      )
    ).resolves.toBe('Image provider is rate limited');
  });

  it('falls back for generic framework reason phrases regardless of case', async () => {
    await expect(
      readErrorMessage(
        res({ statusCode: 500, message: 'Internal server error' }, 500),
        'fallback'
      )
    ).resolves.toBe('fallback');
    await expect(
      readErrorMessage(res({ statusCode: 400, error: 'Bad Request' }, 400), 'fallback')
    ).resolves.toBe('fallback');
  });

  it('maps a 429 BudgetExceeded envelope to localized budget copy, not the raw code', async () => {
    const expected = i18next.t(
      'ai_budget_exceeded',
      'AI budget exceeded — contact your admin to increase limits.'
    );
    await expect(
      readErrorMessage(
        res(
          { statusCode: 429, error: 'BudgetExceeded', message: 'org_budget_exceeded' },
          429
        ),
        'fallback'
      )
    ).resolves.toBe(expected);
    await expect(
      readErrorMessage(
        res(
          { statusCode: 429, error: 'BudgetExceeded', message: 'provider_budget_exceeded' },
          429
        ),
        'fallback'
      )
    ).resolves.toBe(expected);
  });

  it('falls back when the body has nothing usable', async () => {
    await expect(readErrorMessage(res({}), 'fallback')).resolves.toBe('fallback');
    await expect(readErrorMessage(res('nope'), 'fallback')).resolves.toBe('fallback');
    await expect(readErrorMessage(res({ message: [] }), 'fallback')).resolves.toBe('fallback');
  });

  it('falls back when the body is not JSON', async () => {
    await expect(readErrorMessage(badJsonRes(), 'fallback')).resolves.toBe('fallback');
  });
});

describe('readErrorEnvelope', () => {
  it('keeps the machine-readable code next to the human message', async () => {
    await expect(
      readErrorEnvelope(
        res({
          statusCode: 403,
          error: 'NO_WORKSPACE',
          message: 'Your account is not a member of an active workspace',
        }),
        'fallback'
      )
    ).resolves.toEqual({
      code: 'NO_WORKSPACE',
      message: 'Your account is not a member of an active workspace',
    });
  });

  it('has no code when the body carries only a message', async () => {
    await expect(
      readErrorEnvelope(res({ message: 'Budget exceeded', statusCode: 402 }), 'fallback')
    ).resolves.toEqual({ code: '', message: 'Budget exceeded' });
  });

  it('falls back without a code when the body is unreadable', async () => {
    await expect(readErrorEnvelope(badJsonRes(), 'fallback')).resolves.toEqual({
      code: '',
      message: 'fallback',
    });
  });
});
