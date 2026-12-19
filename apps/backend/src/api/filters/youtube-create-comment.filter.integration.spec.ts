import 'reflect-metadata';
import { Controller, Get, INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Sentry from '@sentry/nestjs';

const sdk = vi.hoisted(() => ({
  commentThreadsInsert: vi.fn(),
}));

vi.mock('@sentry/nestjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

vi.mock('googleapis', () => ({
  google: {
    auth: {
      OAuth2: vi.fn(function OAuth2Mock() {
        return { setCredentials: vi.fn() };
      }),
    },
    youtube: vi.fn(() => ({
      commentThreads: { insert: sdk.commentThreadsInsert },
    })),
  },
  youtube_v3: {},
}));

import { YoutubeProvider } from '@postmill-ai/provider-youtube';
import { PROVIDER_KERNEL } from '@postmill-ai/nestjs-libraries/providers/providers.module';
import { ProviderExceptionFilter } from './provider-exception.filter';
import { SentryReportFilter } from './sentry-report.filter';

@Controller('/youtube-comment')
class YoutubeCommentController {
  @Get()
  async create() {
    return new YoutubeProvider().createComment(
      'id',
      'access-token',
      'video-1',
      'hello',
      {} as any
    );
  }
}

/**
 * End-to-end filter-chain contract for KAN-2506: a definite 4xx
 * commentThreads.insert rejection is translated by the YouTube adapter into a
 * typed provider error, so ProviderExceptionFilter answers a sanitized 400/422
 * and the SentryReportFilter backstop never sees the raw SDK rejection.
 */
describe('YouTube createComment 4xx through the global filter chain', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const backstop = new SentryReportFilter({
      httpAdapter: { reply: vi.fn(), isHeadersSent: () => false },
    } as any);
    const testingModule = await Test.createTestingModule({
      controllers: [YoutubeCommentController],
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

  beforeEach(() => {
    vi.clearAllMocks();
    sdk.commentThreadsInsert.mockReset();
  });

  it('answers a 4xx rejection as 422 with a safe message and no Sentry capture', async () => {
    sdk.commentThreadsInsert.mockRejectedValue(
      Object.assign(
        new Error(
          'request to https://www.googleapis.com/youtube/v3/commentThreads?access_token=secret-token failed'
        ),
        {
          response: {
            status: 400,
            data: { error: { message: 'raw upstream detail' } },
          },
        }
      )
    );

    const response = await fetch(`${baseUrl}/youtube-comment`);

    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body).toEqual({
      statusCode: 422,
      error: 'BadBodyError',
      message:
        'YouTube rejected the comment. Check the comment content and the channel permissions, then try again.',
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('secret-token');
    expect(serialized).not.toContain('raw upstream detail');
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('answers an authentication rejection as 400 reconnect with no Sentry capture', async () => {
    sdk.commentThreadsInsert.mockRejectedValue(
      Object.assign(new Error('Unauthorized'), {
        response: { status: 401, data: { error: { message: 'Unauthorized' } } },
      })
    );

    const response = await fetch(`${baseUrl}/youtube-comment`);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toEqual({
      statusCode: 400,
      error: 'RefreshTokenError',
      message:
        'Token expired or invalid, please reconnect your YouTube account.',
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('answers a 403 comments-disabled rejection as 422 without asking to reconnect', async () => {
    sdk.commentThreadsInsert.mockRejectedValue(
      Object.assign(
        new Error(
          'request to https://www.googleapis.com/youtube/v3/commentThreads?access_token=secret-token failed'
        ),
        {
          response: {
            status: 403,
            data: {
              error: {
                code: 403,
                message: 'The video has comments disabled.',
                errors: [{ reason: 'commentsDisabled' }],
              },
            },
          },
        }
      )
    );

    const response = await fetch(`${baseUrl}/youtube-comment`);

    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body).toEqual({
      statusCode: 422,
      error: 'BadBodyError',
      message:
        'YouTube rejected the comment. Check the comment content and the channel permissions, then try again.',
    });
    expect(JSON.stringify(body)).not.toContain('reconnect');
    expect(JSON.stringify(body)).not.toContain('secret-token');
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });
});
