import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ArgumentsHost, HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as Sentry from '@sentry/nestjs';

vi.mock('@sentry/nestjs', () => ({ captureException: vi.fn() }));
import { SentryReportFilter } from './sentry-report.filter';

/**
 * Backstop filter contract: unexpected (non-HttpException) errors that fall
 * past the specific filters must be reported to Sentry — previously they only
 * hit the Nest log (prod gap: the HeyGen catalog-timeout 500 never reached
 * Sentry, 2026-10-22). Deliberate HttpExceptions (4xx) and missing-record
 * Prisma lookups stay quiet; unexpected errors and 5xx envelopes remain visible.
 */
describe('SentryReportFilter', () => {
  const reply = vi.fn();
  const filter = new SentryReportFilter({
    httpAdapter: {
      reply,
      isHeadersSent: () => false,
      getRequestUrl: (req: { url: string }) => req.url,
    },
  } as any);
  const loggerWarn = vi.spyOn((filter as any)._logger, 'warn').mockImplementation(() => {});

  const makeHost = () =>
    ({
      switchToHttp: () => ({
        getResponse: () => 'response',
        getRequest: () => ({ url: '/media/heygen/avatars' }),
      }),
      getArgByIndex: (i: number) => [{ url: '/media/heygen/avatars' }, 'response'][i],
    }) as unknown as ArgumentsHost;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports unexpected errors to Sentry and still renders the 500 response', () => {
    filter.catch(new Error('safeFetch request timed out after 30000ms'), makeHost());

    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        mechanism: { handled: false, type: 'postmill.global_filter' },
      }),
    );
    expect(reply).toHaveBeenCalledWith(
      'response',
      expect.objectContaining({ statusCode: 500 }),
      500,
    );
  });

  it('does not report deliberate 4xx HttpExceptions', () => {
    filter.catch(new HttpException('Forbidden', 403), makeHost());

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith('response', expect.anything(), 403);
  });

  it('does not report a budget refusal rendered as 429', () => {
    const refusal = new HttpException(
      { statusCode: 429, error: 'BudgetExceeded', message: 'org_budget_exceeded' },
      429,
    );
    filter.catch(refusal, makeHost());

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith(
      'response',
      expect.objectContaining({ statusCode: 429, error: 'BudgetExceeded' }),
      429,
    );
  });

  it.each([409, 422, 429])(
    'does not report the deliberate %i answers the AI user routes now return',
    (status) => {
      filter.catch(new HttpException('AI is not configured', status), makeHost());

      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledWith('response', expect.anything(), status);
    },
  );

  it('reports 5xx HttpExceptions (controllers wrap root causes into 500 envelopes)', () => {
    filter.catch(new HttpException('Cannot read private member …', 500), makeHost());

    expect(Sentry.captureException).toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith('response', expect.anything(), 500);
  });

  it('turns a Prisma missing-record error into a quiet 404', () => {
    const error = new Prisma.PrismaClientKnownRequestError('Record not found', {
      code: 'P2025',
      clientVersion: 'test',
      meta: { modelName: 'Design', cause: 'Nested connect target is missing' },
    });

    filter.catch(error, makeHost());

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(loggerWarn).toHaveBeenCalledWith(
      'Prisma P2025 answered as 404 (model=Design, cause=Nested connect target is missing)',
    );
    expect(reply).toHaveBeenCalledWith(
      'response',
      expect.objectContaining({ statusCode: 404 }),
      404,
    );
  });

  it('keeps other Prisma request failures reportable', () => {
    const error = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
    });

    filter.catch(error, makeHost());

    expect(Sentry.captureException).toHaveBeenCalledWith(error, expect.anything());
    expect(reply).toHaveBeenCalledWith('response', expect.anything(), 500);
  });
});
