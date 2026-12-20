import 'reflect-metadata';
import { Controller, Get, INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as Sentry from '@sentry/nestjs';
import { BadBodyError } from '@postmill-ai/nestjs-libraries/inngest/errors';
import { PROVIDER_KERNEL } from '@postmill-ai/nestjs-libraries/providers/providers.module';
import { SocialRateLimitError } from '@postmill-ai/provider-kernel';
import { ProviderExceptionFilter } from './provider-exception.filter';
import { SentryReportFilter } from './sentry-report.filter';

vi.mock('@sentry/nestjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

@Controller('/bad-body')
class BadBodyController {
  @Get()
  get() {
    throw new BadBodyError(
      'channel-1',
      '{"error":"raw upstream body","access_token":"secret"}',
      '{"message":"request body"}',
      'You are not permitted to perform this action',
      403,
    );
  }
}

@Controller('/rate-limited')
class RateLimitedController {
  @Get()
  get() {
    throw new SocialRateLimitError(
      'reddit',
      429,
      'Reddit is rate-limiting requests: you are doing that too much',
    );
  }
}

/**
 * End-to-end filter-chain contract for KAN-899: a provider `BadBodyError`
 * thrown from a route is answered 4xx by the typed ProviderExceptionFilter,
 * never captured by the SentryReportFilter backstop as an unhandled 500.
 *
 * Registered in the same order as AppModule: the catch-all FIRST so Nest's
 * reversed global-filter array gives the typed filter the first match.
 */
describe('BadBodyError through the global filter chain', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const backstop = new SentryReportFilter({
      httpAdapter: { reply: vi.fn(), isHeadersSent: () => false },
    } as any);
    const testingModule = await Test.createTestingModule({
      controllers: [BadBodyController, RateLimitedController],
      providers: [
        { provide: APP_FILTER, useValue: backstop },
        { provide: PROVIDER_KERNEL, useValue: { latestActive: vi.fn() } },
        { provide: APP_FILTER, useClass: ProviderExceptionFilter },
      ],
    }).compile();

    app = testingModule.createNestApplication();
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => app.close());

  it('answers 422 with the sanitized provider message and no Sentry capture', async () => {
    vi.clearAllMocks();

    const response = await fetch(`${baseUrl}/bad-body`);

    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body).toEqual({
      statusCode: 422,
      error: 'BadBodyError',
      message: 'You are not permitted to perform this action',
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('raw upstream body');
    expect(serialized).not.toContain('access_token');
    expect(serialized).not.toContain('request body');
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('answers a provider rate limit with 422 and no Sentry capture', async () => {
    vi.clearAllMocks();

    const response = await fetch(`${baseUrl}/rate-limited`);

    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body).toEqual({
      statusCode: 422,
      error: 'SocialRateLimitError',
      message: 'Reddit is rate-limiting requests: you are doing that too much',
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });
});
