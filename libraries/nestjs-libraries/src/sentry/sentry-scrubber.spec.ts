import { describe, expect, it } from 'vitest';
import { scrubBreadcrumb, scrubEvent, scrubLog } from './sentry-scrubber';

const eventWithHeaders = (headers: Record<string, string>, type = 'event') => ({
  type,
  request: { url: 'https://app.example.test/api/v1/posts', headers },
});

describe('scrubEvent', () => {
  it.each([
    ['pm_live_1234567890'],
    ['pos_1234567890'],
  ])('redacts lowercase authorization header %s in error events', (credential) => {
    const event = scrubEvent(eventWithHeaders({ authorization: credential }));

    expect(event.request.headers.authorization).toBe('[REDACTED]');
    expect(JSON.stringify(event)).not.toContain(credential);
  });

  it.each([
    'authorization',
    'Authorization',
    'AUTHORIZATION',
  ])('redacts the authorization header regardless of casing (%s)', (header) => {
    const credential = 'pm_live_case_sensitive_secret';
    const event = scrubEvent(eventWithHeaders({ [header]: credential }));

    expect(event.request.headers[header]).toBe('[REDACTED]');
    expect(JSON.stringify(event)).not.toContain(credential);
  });

  it('redacts lowercase authorization on transaction events', () => {
    const credential = 'pos_transaction_secret';
    const event = scrubEvent(
      eventWithHeaders({ authorization: credential }, 'transaction')
    );

    expect(event.request.headers.authorization).toBe('[REDACTED]');
    expect(JSON.stringify(event)).not.toContain(credential);
  });

  it('matches other sensitive fields case-insensitively in bodies and extras', () => {
    const event = scrubEvent({
      type: 'event',
      request: {
        headers: { 'content-type': 'application/json', Cookie: 'session=secret' },
        data: JSON.stringify({
          APIKEY: 'key-in-body',
          AccessToken: 'token-in-body',
          password: 'password-in-body',
          keep: { value: 'visible' },
        }),
      },
      extra: {
        nested: {
          Authorization: 'header-in-extra',
          refresh_token: 'refresh-in-extra',
          other: 'visible',
        },
      },
    });

    expect(event.request.headers.Cookie).toBe('[REDACTED]');
    expect(event.request.headers['content-type']).toBe('application/json');
    expect(event.request.data).not.toContain('key-in-body');
    expect(event.request.data).not.toContain('token-in-body');
    expect(event.request.data).not.toContain('password-in-body');
    expect(event.request.data).toContain('visible');
    expect(event.extra.nested.Authorization).toBe('[REDACTED]');
    expect(event.extra.nested.refresh_token).toBe('[REDACTED]');
    expect(event.extra.nested.other).toBe('visible');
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

describe('credential headers and extra keys', () => {
  it.each([
    ['x-csrf-token', 'csrf-secret'],
    ['X-CSRF-Token', 'csrf-secret'],
    ['x-api-key', 'api-key-secret'],
    ['Proxy-Authorization', 'proxy-secret'],
    ['set-cookie', 'session=secret'],
    ['Set-Cookie', 'session=secret'],
  ])('redacts the %s header regardless of casing', (header, credential) => {
    const event = scrubEvent(eventWithHeaders({ [header]: credential }));

    expect(event.request.headers[header]).toBe('[REDACTED]');
    expect(JSON.stringify(event)).not.toContain(credential);
  });

  it('redacts OAuth secrets from the referer header', () => {
    const event = scrubEvent(
      eventWithHeaders({
        referer:
          'https://app.example.test/integrations/social/facebook?code=oauth-code&state=oauth-state&keep=visible',
      })
    );

    expect(event.request.headers.referer).toBe(
      'https://app.example.test/integrations/social/facebook?code=[REDACTED]&state=[REDACTED]&keep=visible'
    );
  });

  it('redacts sensitive extra keys case-insensitively, including nested values', () => {
    const event = scrubEvent({
      extra: {
        client_secret: 'client-secret-value',
        'X-Api-Key': 'api-key-value',
        nested: {
          'X-CSRF-Token': 'csrf-value',
          'Set-Cookie': 'session=secret',
          visible: 'kept',
        },
      },
    });

    expect(event.extra.client_secret).toBe('[REDACTED]');
    expect(event.extra['X-Api-Key']).toBe('[REDACTED]');
    expect(event.extra.nested['X-CSRF-Token']).toBe('[REDACTED]');
    expect(event.extra.nested['Set-Cookie']).toBe('[REDACTED]');
    expect(event.extra.nested.visible).toBe('kept');
  });

  it('redacts credential values embedded in extra strings', () => {
    const event = scrubEvent({
      extra: {
        message: 'callback failed: Authorization: Bearer pm_live_extra_secret',
      },
    });

    expect(JSON.stringify(event)).not.toContain('pm_live_extra_secret');
    expect(event.extra.message).toContain('[REDACTED]');
  });
});

describe('request URL and query strings', () => {
  it('redacts OAuth secrets from request.url', () => {
    const event = scrubEvent({
      request: {
        url: 'https://app.example.test/auth/callback?code=oauth-code&state=oauth-state&signature=oauth-signature&keep=visible',
      },
    });

    expect(event.request.url).toBe(
      'https://app.example.test/auth/callback?code=[REDACTED]&state=[REDACTED]&signature=[REDACTED]&keep=visible'
    );
  });

  it('redacts sensitive keys in a string query_string', () => {
    const event = scrubEvent({
      request: {
        query_string: 'code=oauth-code&state=oauth-state&signature=oauth-signature&keep=visible',
      },
    });

    expect(event.request.query_string).not.toContain('oauth-code');
    expect(event.request.query_string).not.toContain('oauth-state');
    expect(event.request.query_string).not.toContain('oauth-signature');
    expect(event.request.query_string).toContain('keep=visible');
  });

  it('redacts a leading question mark in query_string', () => {
    const event = scrubEvent({
      request: { query_string: '?code=oauth-code&state=oauth-state&keep=visible' },
    });

    expect(event.request.query_string).toBe('?code=[REDACTED]&state=[REDACTED]&keep=visible');
  });

  it('redacts sensitive keys in object and tuple query_string forms', () => {
    const objectQuery = scrubEvent({
      request: {
        query_string: {
          code: 'oauth-code',
          state: 'oauth-state',
          signature: 'oauth-signature',
          keep: 'visible',
        },
      },
    });
    const tupleQuery = scrubEvent({
      request: {
        query_string: [
          ['code', 'oauth-code'],
          ['state', 'oauth-state'],
          ['keep', 'visible'],
        ],
      },
    });

    expect(objectQuery.request.query_string).toEqual({
      code: '[REDACTED]',
      state: '[REDACTED]',
      signature: '[REDACTED]',
      keep: 'visible',
    });
    expect(tupleQuery.request.query_string).toEqual([
      ['code', '[REDACTED]'],
      ['state', '[REDACTED]'],
      ['keep', 'visible'],
    ]);
  });

  it('redacts signed URL secrets with encoded query keys', () => {
    const event = scrubEvent({
      request: {
        url: 'https://app.example.test/callback?client%5Fsecret=encoded-secret&keep=visible',
      },
    });

    expect(event.request.url).toBe(
      'https://app.example.test/callback?client%5Fsecret=[REDACTED]&keep=visible'
    );
  });
});

describe('credential path segments', () => {
  it.each([
    ['/mcp/SECRETKEY123', '/mcp/[REDACTED]'],
    ['/sse/SECRETKEY123', '/sse/[REDACTED]'],
    ['/message/SECRETKEY123', '/message/[REDACTED]'],
  ])('redacts the MCP API key from request.url %s', (url, expected) => {
    const event = scrubEvent({ request: { url } });

    expect(event.request.url).toBe(expected);
  });

  it('redacts an absolute URL key path while keeping safe query and fragment', () => {
    const event = scrubEvent({
      request: {
        url: 'https://app.example.test/mcp/SECRETKEY123?keep=visible#section',
      },
    });

    expect(event.request.url).toBe(
      'https://app.example.test/mcp/[REDACTED]?keep=visible#section'
    );
  });

  it.each([
    [
      '/media-jobs/webhook/job-123/hmac-secret',
      '/media-jobs/webhook/job-123/[REDACTED]',
    ],
    ['/org-portability/download/download-token', '/org-portability/download/[REDACTED]'],
    ['/webhooks/comms/slack/webhook-token', '/webhooks/comms/slack/[REDACTED]'],
    [
      '/public/design-share/share-token/preview/1/2',
      '/public/design-share/[REDACTED]/preview/1/2',
    ],
    ['/public/campaign-report/report-token', '/public/campaign-report/[REDACTED]'],
    ['/public/analytics-report/report-token', '/public/analytics-report/[REDACTED]'],
    [
      '/public/calendar-share/share-token/posts/ref/approve',
      '/public/calendar-share/[REDACTED]/posts/ref/approve',
    ],
    [
      '/integrations/meta/data-deletion/confirmation-code',
      '/integrations/meta/data-deletion/[REDACTED]',
    ],
  ])('redacts other credential path segments in %s', (url, expected) => {
    const event = scrubEvent({ request: { url } });

    expect(event.request.url).toBe(expected);
  });

  it('redacts Postmill token prefixes in an unenumerated path', () => {
    const event = scrubEvent({
      request: { url: '/legacy/proxy/pm_live_unenumerated/keep' },
    });

    expect(event.request.url).toBe('/legacy/proxy/[REDACTED]/keep');
  });

  it('redacts the path credential from the transaction name', () => {
    const event = scrubEvent({
      transaction: 'GET /mcp/SECRETKEY123',
      request: { url: '/mcp/SECRETKEY123' },
    });

    expect(event.transaction).toBe('GET /mcp/[REDACTED]');
    expect(event.request.url).toBe('/mcp/[REDACTED]');
  });

  it('redacts path credentials from transaction trace and span data', () => {
    const event = scrubEvent({
      type: 'transaction',
      transaction: 'POST /mcp/SECRETKEY123',
      contexts: {
        trace: {
          data: {
            'http.method': 'POST',
            'http.route': '/mcp/SECRETKEY123',
            'http.target': '/mcp/SECRETKEY123?keep=visible',
            'http.url': 'https://app.example.test/mcp/SECRETKEY123?keep=visible',
            'url.full': 'https://app.example.test/mcp/SECRETKEY123?keep=visible',
            'url.path': '/mcp/SECRETKEY123',
          },
        },
      },
      spans: [
        {
          span_id: 'span-1',
          description: 'POST /mcp/SECRETKEY123',
          data: {
            'http.method': 'POST',
            'url.path': '/mcp/SECRETKEY123',
          },
        },
        {
          span_id: 'span-2',
          description: 'POST /api/v1/posts',
          data: { 'http.route': '/api/v1/posts', 'http.status_code': 201 },
        },
      ],
    });

    expect(JSON.stringify(event)).not.toContain('SECRETKEY123');
    expect(JSON.stringify(event)).toContain('[REDACTED]');
    expect(event.contexts.trace.data['url.path']).toBe('/mcp/[REDACTED]');
    expect(event.contexts.trace.data['http.route']).toBe('/mcp/[REDACTED]');
    expect(event.spans[0].description).toBe('POST /mcp/[REDACTED]');
    expect(event.spans[0].data['url.path']).toBe('/mcp/[REDACTED]');
    expect(event.spans[1]).toEqual({
      span_id: 'span-2',
      description: 'POST /api/v1/posts',
      data: { 'http.route': '/api/v1/posts', 'http.status_code': 201 },
    });
  });

  it('leaves ordinary resource paths untouched', () => {
    const event = scrubEvent({
      request: { url: '/api/v1/campaigns/12345?keep=visible' },
    });

    expect(event.request.url).toBe('/api/v1/campaigns/12345?keep=visible');
  });
});

describe('scrubBreadcrumb', () => {
  it('redacts URL secrets from breadcrumb data and messages', () => {
    const breadcrumb = scrubBreadcrumb({
      category: 'fetch',
      data: {
        url: 'https://app.example.test/auth/callback?code=oauth-code&state=oauth-state',
        from: '/login?state=from-state',
        to: '/auth/callback?signature=to-signature',
        method: 'GET',
      },
      message: 'GET https://app.example.test/auth/callback?code=message-code&state=message-state',
    });

    expect(JSON.stringify(breadcrumb)).not.toContain('oauth-code');
    expect(JSON.stringify(breadcrumb)).not.toContain('oauth-state');
    expect(breadcrumb.data.url).toBe(
      'https://app.example.test/auth/callback?code=[REDACTED]&state=[REDACTED]'
    );
    expect(breadcrumb.data.from).toContain('[REDACTED]');
    expect(breadcrumb.data.to).toContain('[REDACTED]');
    expect(breadcrumb.message).not.toContain('message-code');
    expect(breadcrumb.message).not.toContain('message-state');
  });

  it.each(['http', 'fetch'])(
    'drops the split http.query of Sentry %s breadcrumbs',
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

      expect(breadcrumb.data['http.query']).toBeUndefined();
      expect(breadcrumb.data.url).toBe(
        'https://graph.facebook.com/v20.0/oauth/access_token'
      );
      expect(breadcrumb.data.status_code).toBe(200);
      expect(JSON.stringify(breadcrumb)).not.toContain('oauth-code');
      expect(JSON.stringify(breadcrumb)).not.toContain('oauth-state');
    }
  );

  it('redacts path credentials from breadcrumb URLs and messages', () => {
    const breadcrumb = scrubBreadcrumb({
      category: 'fetch',
      data: {
        url: '/mcp/SECRETKEY123',
        from: '/sse/SECRETKEY123',
        to: '/message/SECRETKEY123',
      },
      message: 'GET /mcp/SECRETKEY123',
    });

    expect(breadcrumb.data.url).toBe('/mcp/[REDACTED]');
    expect(breadcrumb.data.from).toBe('/sse/[REDACTED]');
    expect(breadcrumb.data.to).toBe('/message/[REDACTED]');
    expect(breadcrumb.message).toBe('GET /mcp/[REDACTED]');
  });

  it('redacts bare token prefixes and caps message length', () => {
    const breadcrumb = scrubBreadcrumb({
      message: `request failed with token pm_live_breadcrumb_secret ${'x'.repeat(600)}`,
    });

    expect(breadcrumb.message).not.toContain('pm_live_breadcrumb_secret');
    expect(breadcrumb.message.length).toBeLessThanOrEqual(500);
  });
});

describe('KAN-1200 signed asset URLs', () => {
  it('redacts URLs in exception values while keeping status and host context', () => {
    const result = scrubEvent({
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
    });

    expect(result.exception.values[0].value).toBe(
      'Render media download failed (403) for asset-0 from https://cdn.example.com',
    );
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('X-Amz-Credential');
    expect(JSON.stringify(result)).not.toContain('/clip.mp4');
  });

  it('redacts JSON-escaped URLs and userinfo in exception values', () => {
    const result = scrubEvent({
      exception: {
        values: [
          {
            value:
              'failed {"url":"https:\\/\\/user:pass@bucket.s3.amazonaws.com\\/o?token=abc"}',
          },
        ],
      },
    });

    expect(result.exception.values[0].value).toBe(
      'failed {"url":"https://bucket.s3.amazonaws.com"}',
    );
  });

  it('redacts exception, message, logentry, request, extra and user fields', () => {
    const result = scrubEvent({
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
    });

    expect(result.message).toBe('GET https://cdn.example.com failed');
    expect(result.logentry.message).toBe('signed https://cdn.example.com');
    expect(result.request.url).toBe(
      'https://api.example.com/media/render-asset/job/file?token=[REDACTED]'
    );
    expect(result.request.cookies).toBe('[REDACTED]');
    expect(result.user).toEqual({ email: '[REDACTED]', username: '[REDACTED]' });
    expect(result.extra.source).toBe('https://cdn.example.com');
    expect(result.extra.nested.url).toBe('https://cdn.example.com');
    expect(result.exception.values[0].value).toBe('boom https://cdn.example.com');
  });

  it('drops Inngest request bodies and redacts credential-prefixed values', () => {
    const result = scrubEvent({
      request: {
        url: 'https://api.example.com/api/inngest',
        headers: { 'x-inngest-signature': 'sig' },
        data: '{"organizationId":"org-1"}',
      },
      extra: { note: 'Authorization: Bearer abc' },
    });

    expect(result.request.data).toBeUndefined();
    expect(result.extra.note).toBe('[REDACTED]');
  });

  it('drops split query and fragment fields from fetch breadcrumbs', () => {
    const result = scrubBreadcrumb({
      category: 'fetch',
      message: 'GET https://cdn.example.com/bucket/clip.mp4',
      data: {
        url: 'https://cdn.example.com/bucket/clip.mp4',
        status_code: 403,
        'http.query': '?X-Amz-Credential=key&X-Amz-Signature=deadbeefsig',
        'http.fragment': 'fragmenttoken',
        'http.response.status_code': 403,
      },
    });

    expect(result.data.url).toBe('https://cdn.example.com/bucket/clip.mp4');
    expect(result.data['http.query']).toBeUndefined();
    expect(result.data['http.fragment']).toBeUndefined();
    expect(result.data.status_code).toBe(403);
    expect(result.data['http.response.status_code']).toBe(403);
    expect(JSON.stringify(result)).not.toContain('deadbeefsig');
    expect(JSON.stringify(result)).not.toContain('fragmenttoken');
  });

  it('drops split query fields from span data and trace context data', () => {
    const result = scrubEvent({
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
    });

    expect(result.spans[0].data['url.full']).toBe(
      'https://cdn.example.com/bucket/clip.mp4'
    );
    expect(result.spans[0].data['url.query']).toBeUndefined();
    expect(result.spans[0].data['http.query']).toBeUndefined();
    expect(result.spans[0].data['http.response.status_code']).toBe(403);
    expect(result.contexts.trace.data['url.full']).toBe(
      'https://cdn.example.com/bucket/clip.mp4?X-Amz-Signature=[REDACTED]'
    );
    expect(JSON.stringify(result)).not.toContain('deadbeefsig');
  });

  it('redacts URLs in breadcrumb messages and data, then bounds the message', () => {
    const result = scrubBreadcrumb({
      message: `failed https://cdn.example.com/a?token=secret ${'x'.repeat(600)}`,
      data: { url: 'https://cdn.example.com/b?X-Amz-Signature=abc' },
    });

    expect(result.message).toHaveLength(500);
    expect(result.message).toContain('https://cdn.example.com');
    expect(result.message).not.toContain('secret');
    expect(result.data.url).toBe(
      'https://cdn.example.com/b?X-Amz-Signature=[REDACTED]'
    );
  });

  it('redacts embedded URLs in slash-leading values', () => {
    const value =
      '/redirect?next=https://cdn.example.com/clip.mp4?X-Amz-Signature=secret';
    const event = scrubEvent({ extra: { link: value } });
    const breadcrumb = scrubBreadcrumb({ message: value });

    expect(event.extra.link).toBe('/redirect?next=https://cdn.example.com');
    expect(breadcrumb.message).toBe('/redirect?next=https://cdn.example.com');
    expect(JSON.stringify(event)).not.toContain('secret');
    expect(JSON.stringify(breadcrumb)).not.toContain('secret');
  });
});

describe('scrubLog', () => {
  it('redacts secrets from log messages and attributes', () => {
    const log = scrubLog({
      level: 'error',
      message:
        'OAuth failed Authorization: Bearer pm_live_log_secret at https://app.example.test/callback?code=log-code&state=log-state',
      attributes: {
        token: 'pm_live_attribute_secret',
        'http.url': 'https://app.example.test/callback?code=attribute-code&keep=visible',
        'user.email': 'person@example.test',
        nested: { 'X-Api-Key': 'nested-api-key', visible: 'kept' },
        templateValue: { value: 'Bare pm_live_typed_secret', type: 'string' },
      },
    });

    expect(log.message).not.toContain('pm_live_log_secret');
    expect(log.message).not.toContain('log-code');
    expect(log.message).not.toContain('log-state');
    expect(log.message).toContain('[REDACTED]');
    expect(log.attributes.token).toBe('[REDACTED]');
    expect(log.attributes['http.url']).toBe(
      'https://app.example.test/callback?code=[REDACTED]&keep=visible'
    );
    expect(log.attributes['user.email']).toBe('[REDACTED]');
    expect(log.attributes.nested['X-Api-Key']).toBe('[REDACTED]');
    expect(log.attributes.nested.visible).toBe('kept');
    expect(log.attributes.templateValue).toEqual({
      value: 'Bare [REDACTED]',
      type: 'string',
    });
  });

  it('scrubs parameterized log messages without dropping their template metadata', () => {
    const message = Object('failed for pm_live_template_secret') as string & {
      __sentry_template_string__?: string;
      __sentry_template_values__?: unknown[];
    };
    message.__sentry_template_string__ = 'failed for %s';
    message.__sentry_template_values__ = ['pm_live_template_secret'];

    const log = scrubLog({ level: 'error', message });

    expect(String(log.message)).toBe('failed for [REDACTED]');
    expect(log.message.__sentry_template_string__).toBe('failed for %s');
    expect(log.message.__sentry_template_values__).toEqual(['[REDACTED]']);
  });
});

describe('OAuth request bodies', () => {
  it('redacts code and state in the channel-connect body', () => {
    const event = scrubEvent({
      type: 'event',
      request: {
        url: 'https://app.example.test/integrations/social/x/connect',
        data: JSON.stringify({
          code: 'oauth-code',
          state: 'oauth-state',
          keep: 'visible',
        }),
      },
    });

    expect(JSON.parse(event.request.data)).toEqual({
      code: '[REDACTED]',
      state: '[REDACTED]',
      keep: 'visible',
    });
    expect(event.request.data).not.toContain('oauth-code');
    expect(event.request.data).not.toContain('oauth-state');
  });

  it('keeps a body field named code on another route', () => {
    const event = scrubEvent({
      type: 'event',
      request: {
        url: '/integrations/provider/x/settings',
        data: JSON.stringify({ code: 'validation_error', keep: 'visible' }),
      },
    });

    expect(JSON.parse(event.request.data)).toEqual({
      code: 'validation_error',
      keep: 'visible',
    });
  });

  it('redacts the activation code on /auth/activate', () => {
    const event = scrubEvent({
      type: 'event',
      request: {
        url: '/auth/activate',
        data: JSON.stringify({
          code: 'activation-token',
          datafast_visitor_id: 'visitor-1',
          keep: 'visible',
        }),
      },
    });

    expect(JSON.parse(event.request.data)).toEqual({
      code: '[REDACTED]',
      datafast_visitor_id: 'visitor-1',
      keep: 'visible',
    });
    expect(event.request.data).not.toContain('activation-token');
  });

  it('redacts the reset token on /auth/forgot-return', () => {
    const event = scrubEvent({
      type: 'event',
      request: {
        url: '/auth/forgot-return',
        data: JSON.stringify({ token: 'reset-token', keep: 'visible' }),
      },
    });

    expect(JSON.parse(event.request.data)).toEqual({
      token: '[REDACTED]',
      keep: 'visible',
    });
    expect(event.request.data).not.toContain('reset-token');
  });
});
