import { describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ProviderUpstreamError } from '@postmill-ai/provider-kernel';
import { DefaultNotConfiguredError } from '../defaults/defaults.errors';
import {
  AiConfigurationError,
  BudgetExceeded,
  CapabilityNotAvailable,
  GuardrailViolation,
} from './errors';
import { rethrowAiRouteError } from './rethrow-ai-route-error';

const capture = (err: unknown): unknown => {
  try {
    rethrowAiRouteError(err, 'Thing is temporarily unavailable');
  } catch (rethrown) {
    return rethrown;
  }
  throw new Error('expected a rethrow');
};

describe('rethrowAiRouteError', () => {
  it('leaves deliberate HttpExceptions unchanged', () => {
    const original = new BadRequestException('RAG is not enabled');
    expect(capture(original)).toBe(original);
  });

  it('rethrows ProviderUpstreamError for the global 502 filter', () => {
    const upstream = new ProviderUpstreamError(
      { domain: 'ai', providerId: 'openai', providerName: 'OpenAI' },
      'auth',
      'Incorrect API key',
      401,
    );
    expect(capture(upstream)).toBe(upstream);
  });

  it('maps AiConfigurationError to 422 with the settings message', () => {
    const result = capture(
      new AiConfigurationError(
        'AI is not configured for this organization. Go to Settings → AI to configure a provider.',
      ),
    ) as HttpException;
    expect(result.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect(result.message).toContain('Settings → AI');
  });

  it('maps BudgetExceeded to 429 with the frontend envelope', () => {
    const result = capture(
      new BudgetExceeded('Monthly cap exceeded', 'utility', 'org-1'),
    ) as HttpException;

    expect(result.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(result.getResponse()).toMatchObject({
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      error: 'BudgetExceeded',
      message: 'Monthly cap exceeded',
    });
  });

  it('maps GuardrailViolation to 403', () => {
    const result = capture(
      new GuardrailViolation('Blocked', 'pii', 'block'),
    ) as HttpException;
    expect(result.getStatus()).toBe(HttpStatus.FORBIDDEN);
  });

  it('maps CapabilityNotAvailable to 409 with its message', () => {
    const result = capture(
      new CapabilityNotAvailable('No embedding model', 'embedding'),
    ) as HttpException;
    expect(result.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(result.message).toBe('No embedding model');
  });

  it('maps DefaultNotConfiguredError to 409 with its message', () => {
    const result = capture(
      new DefaultNotConfiguredError('vision'),
    ) as HttpException;
    expect(result.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(result.message).toBe('No default configured for category: vision');
  });

  it('keeps only real failures as 500 and attaches the cause', () => {
    const rootCause = new Error('database exploded');
    const result = capture(rootCause) as HttpException;

    expect(result.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(result.cause).toBe(rootCause);
  });

  it('logs the root cause of a real failure', () => {
    const errorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const rootCause = new Error('database exploded');

    capture(rootCause);

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Thing is temporarily unavailable: database exploded'),
      expect.stringContaining('database exploded'),
    );
    errorSpy.mockRestore();
  });
});
