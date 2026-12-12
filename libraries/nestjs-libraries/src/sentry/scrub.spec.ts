import { describe, expect, it } from 'vitest';
import { scrubBreadcrumb, scrubEvent } from './scrub';

describe('scrubEvent', () => {
  it('redacts URLs in exception values while keeping status and host context', () => {
    const event = {
      exception: {
        values: [
          {
            type: 'Error',
            value:
              'Render media download failed (403) for asset-0 from ' +
              'https://cdn.example.com/clip.mp4?X-Amz-Signature=secret&X-Amz-Credential=key',
          },
        ],
      },
    };

    const result = scrubEvent(event);

    expect(result.exception.values[0].value).toBe(
      'Render media download failed (403) for asset-0 from https://cdn.example.com',
    );
    expect(result.exception.values[0].value).not.toContain('secret');
    expect(result.exception.values[0].value).not.toContain('X-Amz-Credential');
    expect(result.exception.values[0].value).not.toContain('/clip.mp4');
  });

  it('redacts JSON-escaped URLs and userinfo in exception values', () => {
    const event = {
      exception: {
        values: [
          {
            value:
              'failed {"url":"https:\\/\\/user:pass@bucket.s3.amazonaws.com\\/o?token=abc"}',
          },
        ],
      },
    };

    const result = scrubEvent(event);

    expect(result.exception.values[0].value).toBe(
      'failed {"url":"https://bucket.s3.amazonaws.com"}',
    );
  });

  it('redacts exception, message, logentry, request, extra, and user fields', () => {
    const event = {
      message: 'GET https://cdn.example.com/a?token=secret failed',
      logentry: { message: 'signed https://cdn.example.com/b?X-Amz-Signature=abc' },
      request: {
        url: 'https://api.example.com/media/render-asset/job/file?token=secret',
        headers: { authorization: 'Bearer token', accept: 'application/json' },
        cookies: { session: 'abc' },
      },
      user: { email: 'user@example.com', username: 'user' },
      extra: {
        source: 'https://cdn.example.com/clip.mp4?X-Amz-Signature=abc',
        nested: { url: 'https://user:pass@cdn.example.com/private?token=secret' },
      },
      exception: { values: [{ value: 'boom https://cdn.example.com/x?token=secret' }] },
    };

    const result = scrubEvent(event);

    expect(result.message).toBe('GET https://cdn.example.com failed');
    expect(result.logentry.message).toBe('signed https://cdn.example.com');
    expect(result.request.url).toBe('https://api.example.com');
    expect(result.request.cookies).toBe('[REDACTED]');
    expect(result.user).toEqual({ email: '[REDACTED]', username: '[REDACTED]' });
    expect(result.extra.source).toBe('https://cdn.example.com');
    expect(result.extra.nested.url).toBe('https://cdn.example.com');
    expect(result.exception.values[0].value).toBe('boom https://cdn.example.com');
  });

  it('drops Inngest request bodies and redacts credential-prefixed values', () => {
    const event = {
      request: {
        url: 'https://api.example.com/api/inngest',
        headers: { 'x-inngest-signature': 'sig' },
        data: '{"organizationId":"org-1"}',
      },
      extra: { note: 'Authorization: Bearer abc' },
    };

    const result = scrubEvent(event);

    expect(result.request.data).toBeUndefined();
    expect(result.extra.note).toBe('[REDACTED]');
  });
});

describe('Sentry outgoing-fetch query fields', () => {
  it('drops split query and fragment fields from fetch breadcrumbs', () => {
    const breadcrumb = {
      category: 'fetch',
      message: 'GET https://cdn.example.com/bucket/clip.mp4',
      data: {
        url: 'https://cdn.example.com/bucket/clip.mp4',
        status_code: 403,
        'http.query': '?X-Amz-Credential=key&X-Amz-Signature=deadbeefsig',
        'http.fragment': 'fragmenttoken',
        'http.response.status_code': 403,
      },
    };

    const result = scrubBreadcrumb(breadcrumb);

    expect(result.data.url).toBe('https://cdn.example.com');
    expect(result.data['http.query']).toBeUndefined();
    expect(result.data['http.fragment']).toBeUndefined();
    expect(result.data.status_code).toBe(403);
    expect(result.data['http.response.status_code']).toBe(403);
    expect(JSON.stringify(result)).not.toContain('deadbeefsig');
    expect(JSON.stringify(result)).not.toContain('fragmenttoken');
  });

  it('drops split query fields from span data and trace context data', () => {
    const event = {
      type: 'transaction',
      spans: [
        {
          op: 'http.client',
          description: 'GET https://cdn.example.com/bucket/clip.mp4',
          data: {
            'http.method': 'GET',
            'http.response.status_code': 403,
            url: 'https://cdn.example.com/bucket/clip.mp4',
            'url.full': 'https://cdn.example.com/bucket/clip.mp4',
            'url.query': '?X-Amz-Credential=key&X-Amz-Signature=deadbeefsig',
            'http.query': '?X-Amz-Credential=key&X-Amz-Signature=deadbeefsig',
          },
        },
      ],
      contexts: {
        trace: {
          data: {
            'url.full':
              'https://cdn.example.com/bucket/clip.mp4?X-Amz-Signature=deadbeefsig',
          },
        },
      },
    };

    const result = scrubEvent(event);

    expect(result.spans[0].data['url.full']).toBe('https://cdn.example.com');
    expect(result.spans[0].data['url.query']).toBeUndefined();
    expect(result.spans[0].data['http.query']).toBeUndefined();
    expect(result.spans[0].data['http.response.status_code']).toBe(403);
    expect(result.contexts.trace.data['url.full']).toBe(
      'https://cdn.example.com',
    );
    expect(JSON.stringify(result)).not.toContain('deadbeefsig');
  });
});

describe('scrubBreadcrumb', () => {
  it('redacts URLs in breadcrumb messages and data, then bounds the message', () => {
    const breadcrumb = {
      message: `failed https://cdn.example.com/a?token=secret ${'x'.repeat(600)}`,
      data: { url: 'https://cdn.example.com/b?X-Amz-Signature=abc' },
    };

    const result = scrubBreadcrumb(breadcrumb);

    expect(result.message).toHaveLength(500);
    expect(result.message).toContain('https://cdn.example.com');
    expect(result.message).not.toContain('secret');
    expect(result.data.url).toBe('https://cdn.example.com');
  });
});
