import { describe, expect, it } from 'vitest';
import {
  scrubBreadcrumb,
  scrubEvent,
  scrubRequestBody,
  scrubUrl,
} from './scrubber';

const credential = 'pm_live_1234567890';
const refreshToken = 'refresh-token-value';
const authToken = 'auth-jwt-value';

describe('shared Sentry scrubber', () => {
  it.each(['authorization', 'Authorization', 'AUTHORIZATION'])(
    'redacts the authorization header regardless of casing (%s)',
    (header) => {
      const event = scrubEvent({
        request: { headers: { [header]: credential } },
      });

      expect(event.request.headers[header]).toBe('[REDACTED]');
      expect(JSON.stringify(event)).not.toContain(credential);
    }
  );

  it('redacts OAuth secrets from the referer header', () => {
    const event = scrubEvent({
      request: {
        headers: {
          referer:
            'https://app.example.test/integrations/social/facebook?code=oauth-code&state=oauth-state&keep=visible',
        },
      },
    });

    expect(event.request.headers.referer).toBe(
      'https://app.example.test/integrations/social/facebook?code=[REDACTED]&state=[REDACTED]&keep=visible'
    );
  });

  it('redacts cookies, auth and refresh_token from request data', () => {
    const event = scrubEvent({
      request: {
        headers: {
          cookie: `auth=${authToken}; refresh_token=${refreshToken}`,
          'set-cookie': `auth=${authToken}`,
          'content-type': 'application/json',
        },
        cookies: { auth: authToken, refresh_token: refreshToken },
        data: JSON.stringify({
          auth: authToken,
          refresh_token: refreshToken,
          keep: 'visible',
        }),
      },
      extra: {
        refresh_token: refreshToken,
        nested: { Authorization: credential, keep: 'visible' },
      },
    });

    expect(event.request.headers.cookie).toBe('[REDACTED]');
    expect(event.request.headers['set-cookie']).toBe('[REDACTED]');
    expect(event.request.headers['content-type']).toBe('application/json');
    expect(event.request.cookies).toBe('[REDACTED]');
    expect(event.request.data).not.toContain(authToken);
    expect(event.request.data).not.toContain(refreshToken);
    expect(event.request.data).toContain('visible');
    expect(event.extra.refresh_token).toBe('[REDACTED]');
    expect(event.extra.nested.Authorization).toBe('[REDACTED]');
    expect(event.extra.nested.keep).toBe('visible');
    expect(JSON.stringify(event)).not.toContain(authToken);
    expect(JSON.stringify(event)).not.toContain(refreshToken);
    expect(JSON.stringify(event)).not.toContain(credential);
  });

  it('redacts sensitive query parameters in URLs and preserves the rest', () => {
    const url =
      'https://app.example.test/callback?code=oauth-code&state=oauth-state&signature=signed&access_token=token&keep=1#section';

    expect(scrubUrl(url)).toBe(
      'https://app.example.test/callback?code=[REDACTED]&state=[REDACTED]&signature=[REDACTED]&access_token=[REDACTED]&keep=1#section'
    );
  });

  it('redacts sensitive query parameters in request url and query_string', () => {
    const event = scrubEvent({
      request: {
        url: 'https://app.example.test/api/posts?token=secret-token&keep=1',
        query_string: 'refresh_token=secret-refresh&page=2',
      },
    });
    const objectEvent = scrubEvent({
      request: {
        query_string: { api_key: 'secret-key', page: '3' },
      },
    });

    expect(event.request.url).toBe(
      'https://app.example.test/api/posts?token=[REDACTED]&keep=1'
    );
    expect(event.request.query_string).toBe(
      'refresh_token=[REDACTED]&page=2'
    );
    expect(objectEvent.request.query_string).toEqual({
      api_key: '[REDACTED]',
      page: '3',
    });
  });

  it('scrubs nested request bodies and extras', () => {
    expect(
      scrubRequestBody({
        user: { password: 'p', profile: { email: 'e@example.test' } },
        list: [{ accessToken: 'a' }, { keep: 'visible' }],
      })
    ).toEqual({
      user: { password: '[REDACTED]', profile: { email: 'e@example.test' } },
      list: [{ accessToken: '[REDACTED]' }, { keep: 'visible' }],
    });
  });

  it('redacts user email and username', () => {
    const event = scrubEvent({
      user: { id: '42', email: 'person@example.test', username: 'person' },
    });

    expect(event.user).toEqual({
      id: '42',
      email: '[REDACTED]',
      username: '[REDACTED]',
    });
  });

  it('scrubs breadcrumb URL data and caps long messages', () => {
    const breadcrumb = scrubBreadcrumb({
      category: 'fetch',
      data: {
        url: 'https://app.example.test/api?token=secret&keep=1',
        from: '/a?code=secret-code',
        method: 'GET',
      },
      message: 'x'.repeat(600),
    });

    expect(breadcrumb.data.url).toBe(
      'https://app.example.test/api?token=[REDACTED]&keep=1'
    );
    expect(breadcrumb.data.from).toBe('/a?code=[REDACTED]');
    expect(breadcrumb.data.method).toBe('GET');
    expect(breadcrumb.message).toHaveLength(500);
  });

  it.each(['http', 'fetch'])(
    'redacts OAuth secrets from the http.query of Sentry %s breadcrumbs',
    (category) => {
      const breadcrumb = scrubBreadcrumb({
        category,
        data: {
          url: 'https://graph.facebook.com/v20.0/oauth/access_token',
          'http.method': 'GET',
          'http.query': '?client_id=123&code=oauth-code&state=oauth-state&keep=visible',
          status_code: 200,
        },
      });

      expect(breadcrumb.data['http.query']).toBe(
        '?client_id=123&code=[REDACTED]&state=[REDACTED]&keep=visible'
      );
    }
  );

  it('redacts OAuth query secrets from transaction trace and span data', () => {
    const event = scrubEvent({
      type: 'transaction',
      contexts: {
        trace: {
          data: {
            'http.method': 'GET',
            'http.target': '/auth/callback?code=abc&state=def&keep=visible',
            'http.query': '?code=abc&state=def&keep=visible',
            url: 'https://app.example.test/auth/callback?code=abc&state=def&keep=visible',
            'http.url':
              'https://app.example.test/auth/callback?code=abc&state=def&keep=visible',
          },
        },
      },
      spans: [
        {
          span_id: 'span-1',
          data: {
            'http.method': 'GET',
            'http.target': '/auth/callback?code=abc&state=def&keep=visible',
            'http.query': 'code=abc&state=def&keep=visible',
            url: 'https://app.example.test/auth/callback?code=abc&state=def&keep=visible',
            'http.url':
              'https://app.example.test/auth/callback?code=abc&state=def&keep=visible',
          },
        },
        {
          span_id: 'span-2',
          data: { 'http.method': 'POST', 'http.status_code': 302 },
        },
      ],
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('code=abc');
    expect(serialized).not.toContain('state=def');
    expect(serialized).toContain('[REDACTED]');
    expect(serialized).toContain('keep=visible');
    expect(event.contexts.trace.data['http.method']).toBe('GET');
    expect(event.contexts.trace.data['http.query']).toBe(
      '?code=[REDACTED]&state=[REDACTED]&keep=visible'
    );
    expect(event.spans[0].data['http.target']).toBe(
      '/auth/callback?code=[REDACTED]&state=[REDACTED]&keep=visible'
    );
    expect(event.spans[1]).toEqual({
      span_id: 'span-2',
      data: { 'http.method': 'POST', 'http.status_code': 302 },
    });
  });

  it('redacts Sentry url.full and url.query fields in transactions and spans', () => {
    const event = scrubEvent({
      type: 'transaction',
      contexts: {
        trace: {
          data: {
            'url.full':
              'https://app.example.test/integrations/social/x?code=abc&state=def&keep=visible',
          },
        },
      },
      spans: [
        {
          span_id: 'span-1',
          data: {
            'url.full':
              'https://graph.example.test/oauth/access_token?client_id=1&code=abc&keep=visible',
            'url.query': '?client_id=1&code=abc&keep=visible',
          },
        },
      ],
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('code=abc');
    expect(serialized).not.toContain('state=def');
    expect(serialized).toContain('keep=visible');
    expect(event.contexts.trace.data['url.full']).toBe(
      'https://app.example.test/integrations/social/x?code=[REDACTED]&state=[REDACTED]&keep=visible'
    );
    expect(event.spans[0].data['url.full']).toBe(
      'https://graph.example.test/oauth/access_token?client_id=1&code=[REDACTED]&keep=visible'
    );
    expect(event.spans[0].data['url.query']).toBe(
      '?client_id=1&code=[REDACTED]&keep=visible'
    );
  });

  it('keeps non-secret transaction trace and span data untouched', () => {
    const event = scrubEvent({
      type: 'transaction',
      contexts: { trace: { data: { 'http.target': '/posts?page=2' } } },
      spans: [{ data: { 'http.query': 'page=2&sort=new' } }],
    });

    expect(event.contexts.trace.data['http.target']).toBe('/posts?page=2');
    expect(event.spans[0].data['http.query']).toBe('page=2&sort=new');
  });

  it('drops Inngest request bodies', () => {
    const event = scrubEvent({
      request: {
        url: 'https://app.example.test/api/inngest',
        headers: { 'x-inngest-signature': 'signature' },
        data: JSON.stringify({ secret: 'inngest-body' }),
      },
    });

    expect(event.request.data).toBeUndefined();
  });
});
