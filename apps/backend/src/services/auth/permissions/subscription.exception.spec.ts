import { describe, it, expect, vi } from 'vitest';
import {
  ArgumentsHost,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { SubscriptionExceptionFilter } from './subscription.exception';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from './permission.exception.class';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';

describe('SubscriptionExceptionFilter — unified envelope (402 + url context)', () => {
  const makeHost = () => {
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const response = { status, json };
    const host = {
      switchToHttp: () => ({ getResponse: () => response }),
    } as unknown as ArgumentsHost;
    return { host, status, json };
  };

  it('emits { statusCode, error, message, url } with status 402', () => {
    process.env.FRONTEND_URL = 'https://app.example.com';
    const filter = new SubscriptionExceptionFilter();
    const { host, status, json } = makeHost();

    filter.catch(
      new SubscriptionException({
        section: Sections.CHANNEL,
        action: AuthorizationActions.Create,
      }),
      host
    );

    expect(status).toHaveBeenCalledWith(402);
    const body = json.mock.calls[0][0];
    expect(body.statusCode).toBe(402);
    expect(body.error).toBe('Payment Required');
    expect(typeof body.message).toBe('string');
    // billing upsell link preserved as context, not the whole envelope
    expect(body.url).toBe('https://app.example.com/billing');
  });

  // The exception is also the only reason the frontend dialog can say WHY the
  // write was refused: the payment prompt is `{{message}}` interpolated with
  // the body. A section with no mapped sentence used to emit `message:
  // undefined`, so the dialog rendered "undefined" and the caller fell back to
  // its translated generic warning.
  it('carries a non-empty reason for every billing section', () => {
    for (const section of Object.values(Sections)) {
      const body = new SubscriptionException({
        section,
        action: AuthorizationActions.Create,
      }).getResponse() as { section: Sections; message?: unknown };

      expect(body.section).toBe(section);
      expect(typeof body.message).toBe('string');
      expect((body.message as string).length).toBeGreaterThan(0);
    }
  });

  it('emits the reason the exception carries, including unmapped-route sections', () => {
    const filter = new SubscriptionExceptionFilter();
    const { host, json } = makeHost();

    filter.catch(
      new SubscriptionException({
        section: Sections.ADMIN,
        action: AuthorizationActions.Read,
      }),
      host
    );

    const body = json.mock.calls[0][0];
    expect(body.message).toBe(
      'Only an organization administrator can perform this action.'
    );
  });

  it('falls back to the section reason for a bare { section, action } response', () => {
    const filter = new SubscriptionExceptionFilter();
    const { host, json } = makeHost();

    filter.catch(
      new HttpException(
        { section: Sections.MEDIA, action: AuthorizationActions.Read },
        HttpStatus.PAYMENT_REQUIRED
      ),
      host
    );

    const body = json.mock.calls[0][0];
    expect(body.message).toBe(
      'Media tools are not included in your plan. Please upgrade your subscription to use media tools.'
    );
  });

  it('maps a repository-side QuotaExceededException to the same 402 envelope', () => {
    process.env.FRONTEND_URL = 'https://app.example.com';
    const filter = new SubscriptionExceptionFilter();
    const { host, status, json } = makeHost();

    filter.catch(new QuotaExceededException('video_exports'), host);

    expect(status).toHaveBeenCalledWith(402);
    const body = json.mock.calls[0][0];
    expect(body.statusCode).toBe(402);
    expect(body.error).toBe('Payment Required');
    expect(body.message).toContain('maximum number of video exports');
    expect(body.url).toBe('https://app.example.com/billing');
  });
});
