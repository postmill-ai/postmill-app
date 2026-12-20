import { describe, expect, it } from 'vitest';
import {
  scrubBreadcrumb,
  scrubEvent,
  scrubLog,
  scrubReplayEvent,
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

  it('redacts credential field variants in query parameters', () => {
    const url =
      'https://app.example.test/callback?providerToken=provider-secret&clientSecret=client-secret&tokenUrl=https%3A%2F%2Fissuer.example.test&keep=1';

    expect(scrubUrl(url)).toBe(
      'https://app.example.test/callback?providerToken=[REDACTED]&clientSecret=[REDACTED]&tokenUrl=https%3A%2F%2Fissuer.example.test&keep=1'
    );
    expect(
      scrubEvent({
        request: { query_string: { repeatPassword: 'repeat-secret', keep: '1' } },
      }).request.query_string
    ).toEqual({ repeatPassword: '[REDACTED]', keep: '1' });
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

  it('redacts credential field variants in request bodies', () => {
    const event = scrubEvent({
      request: {
        url: '/auth/forgot-return',
        data: JSON.stringify({
          password: 'password-value',
          repeatPassword: 'repeat-password-value',
          currentPassword: 'current-password-value',
          newPassword: 'new-password-value',
          providerToken: 'provider-token-value',
          clientSecret: 'client-secret-value',
          secretSettings: { openai: 'sk-secret-value' },
          credentials: {
            accessKeyId: 'AKIAEXAMPLE',
            secretAccessKey: 's3-secret-value',
          },
          tokenUrl: 'https://issuer.example.test/token',
          publicKey: 'public-key-value',
          tokenCount: 12,
          keep: 'visible',
        }),
      },
    });

    expect(JSON.parse(event.request.data)).toEqual({
      password: '[REDACTED]',
      repeatPassword: '[REDACTED]',
      currentPassword: '[REDACTED]',
      newPassword: '[REDACTED]',
      providerToken: '[REDACTED]',
      clientSecret: '[REDACTED]',
      secretSettings: '[REDACTED]',
      credentials: '[REDACTED]',
      tokenUrl: 'https://issuer.example.test',
      publicKey: 'public-key-value',
      tokenCount: 12,
      keep: 'visible',
    });
    expect(event.request.data).not.toContain('repeat-password-value');
    expect(event.request.data).not.toContain('current-password-value');
    expect(event.request.data).not.toContain('new-password-value');
    expect(event.request.data).not.toContain('provider-token-value');
    expect(event.request.data).not.toContain('client-secret-value');
    expect(event.request.data).not.toContain('sk-secret-value');
    expect(event.request.data).not.toContain('s3-secret-value');
  });

  it.each([
    '/integrations/social/x/connect',
    '/integrations/social-connect/x',
    '/integrations/provider/x/connect',
    '/integrations/public/provider/x/connect',
    '/auth/oauth/x',
    '/auth/oauth/x/exists',
    '/auth/native/v1/oauth/x/exists',
    '/auth/oauth-mobile-callback',
    '/oauth/authorize',
    '/oauth/token',
    '/settings/comms/oauth/slack/callback',
    '/settings/shortlinks/config/bitly/oauth/callback',
  ])('redacts code and state from the OAuth request body on %s', (url) => {
    const event = scrubEvent({
      request: {
        url,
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

  it('redacts code, state and code_verifier on the versioned native OAuth exchange', () => {
    const event = scrubEvent({
      request: {
        url: 'https://app.example.test/api/auth/native/v1/oauth/google/exists',
        data: JSON.stringify({
          code: 'native-oauth-code',
          state: 'native-oauth-state',
          code_verifier: 'native-code-verifier',
          keep: 'visible',
        }),
      },
    });

    expect(JSON.parse(event.request.data)).toEqual({
      code: '[REDACTED]',
      state: '[REDACTED]',
      code_verifier: '[REDACTED]',
      keep: 'visible',
    });
    expect(event.request.data).not.toContain('native-oauth-code');
    expect(event.request.data).not.toContain('native-oauth-state');
    expect(event.request.data).not.toContain('native-code-verifier');
  });

  it.each([
    '/auth/activate',
    '/auth/verify-email',
    'https://app.example.test/api/auth/activate',
    'https://app.example.test/api/auth/verify-email',
  ])('redacts the account activation/verification code on %s', (url) => {
    const event = scrubEvent({
      request: {
        url,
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

  it('redacts the password-reset token on /auth/forgot-return', () => {
    const event = scrubEvent({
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

  it('redacts the activation, reset and verification tokens in link paths', () => {
    const event = scrubEvent({
      request: {
        url: 'https://app.example.test/auth/activate/activation-jwt',
        headers: {
          referer: 'https://app.example.test/auth/forgot/reset-token?x=1',
        },
      },
    });
    const breadcrumb = scrubBreadcrumb({
      data: {
        from: '/auth/forgot/reset-token',
        to: '/auth/activate/activation-jwt',
      },
    });
    const verifyEvent = scrubEvent({
      request: {
        url: 'https://app.example.test/auth/verify-email/verify-jwt',
      },
    });

    expect(event.request.url).toBe(
      'https://app.example.test/auth/activate/[REDACTED]'
    );
    expect(event.request.headers.referer).toBe(
      'https://app.example.test/auth/forgot/[REDACTED]?x=1'
    );
    expect(breadcrumb.data).toEqual({
      from: '/auth/forgot/[REDACTED]',
      to: '/auth/activate/[REDACTED]',
    });
    expect(verifyEvent.request.url).toBe(
      'https://app.example.test/auth/verify-email/[REDACTED]'
    );
    expect(scrubUrl('https://app.example.test/api/auth/forgot-return')).toBe(
      'https://app.example.test/api/auth/forgot-return'
    );
    expect(JSON.stringify(event)).not.toContain('activation-jwt');
    expect(JSON.stringify(event)).not.toContain('reset-token');
    expect(JSON.stringify(breadcrumb)).not.toContain('activation-jwt');
    expect(JSON.stringify(breadcrumb)).not.toContain('reset-token');
    expect(JSON.stringify(verifyEvent)).not.toContain('verify-jwt');
  });

  it('keeps a body field named code on non-OAuth routes', () => {
    const event = scrubEvent({
      request: {
        url: 'https://app.example.test/integrations/provider/x/settings?keep=visible',
        data: JSON.stringify({ code: 'validation_error', keep: 'visible' }),
      },
    });

    expect(JSON.parse(event.request.data)).toEqual({
      code: 'validation_error',
      keep: 'visible',
    });
  });

  it('redacts OAuth body fields in absolute URLs and object bodies', () => {
    const event = scrubEvent({
      request: {
        url: 'https://app.example.test/api/integrations/social/x/connect?keep=visible',
        data: {
          code: 'oauth-code',
          state: 'oauth-state',
          nested: { code: 'nested-oauth-code', keep: 'visible' },
        },
      },
    });

    expect(event.request.data).toEqual({
      code: '[REDACTED]',
      state: '[REDACTED]',
      nested: { code: '[REDACTED]', keep: 'visible' },
    });
    expect(JSON.stringify(event)).not.toContain('oauth-code');
    expect(JSON.stringify(event)).not.toContain('oauth-state');
  });

  it('keeps code in extra and breadcrumb bodies on OAuth routes', () => {
    const event = scrubEvent({
      request: { url: '/integrations/social/x/connect' },
      extra: { code: 'provider_error_code', state: 'machine-state' },
    });
    const breadcrumb = scrubBreadcrumb({
      data: { code: 'provider_error_code', state: 'machine-state' },
    });

    expect(event.extra).toEqual({
      code: 'provider_error_code',
      state: 'machine-state',
    });
    expect(breadcrumb.data).toEqual({
      code: 'provider_error_code',
      state: 'machine-state',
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
    expect(event.contexts.trace.data['http.query']).toBeUndefined();
    expect(event.spans[0].data['http.query']).toBeUndefined();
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
    expect(serialized).toContain('client_id=1');
    expect(event.contexts.trace.data['url.full']).toBe(
      'https://app.example.test/integrations/social/x?code=[REDACTED]&state=[REDACTED]&keep=visible'
    );
    expect(event.spans[0].data['url.full']).toBe(
      'https://graph.example.test/oauth/access_token?client_id=1&code=[REDACTED]&keep=visible'
    );
    expect(event.spans[0].data['url.query']).toBeUndefined();
  });

  it('keeps non-secret transaction trace paths and drops split query fields', () => {
    const event = scrubEvent({
      type: 'transaction',
      contexts: { trace: { data: { 'http.target': '/posts?page=2' } } },
      spans: [{ data: { 'http.query': 'page=2&sort=new' } }],
    });

    expect(event.contexts.trace.data['http.target']).toBe('/posts?page=2');
    expect(event.spans[0].data['http.query']).toBeUndefined();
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

  it('redacts OAuth code/state/token query values from replay navigation spans', () => {
    const frame = scrubReplayEvent({
      type: 5,
      timestamp: 1,
      data: {
        tag: 'performanceSpan',
        payload: {
          op: 'navigation.push',
          description:
            'https://app.example.test/integrations/social/facebook?code=oauth-code&state=oauth-state&keep=visible',
          startTimestamp: 1,
          endTimestamp: 1,
          data: {
            previous:
              '/integrations/social/facebook?code=old-code&state=old-state&page=2',
          },
        },
      },
    });

    expect(frame.data.payload.description).toBe(
      'https://app.example.test/integrations/social/facebook?code=[REDACTED]&state=[REDACTED]&keep=visible'
    );
    expect(frame.data.payload.data.previous).toBe(
      '/integrations/social/facebook?code=[REDACTED]&state=[REDACTED]&page=2'
    );
    expect(JSON.stringify(frame)).not.toContain('oauth-code');
    expect(JSON.stringify(frame)).not.toContain('old-code');
  });

  it('redacts sensitive query values from replay breadcrumbs', () => {
    const frame = scrubReplayEvent({
      type: 5,
      timestamp: 2,
      data: {
        tag: 'breadcrumb',
        payload: {
          category: 'ui.slowClickDetected',
          message: 'slow click on /posts?access_token=raw-token&keep=1',
          data: {
            url: 'https://app.example.test/integrations/social/x?token=raw-url-token&keep=1',
            route: '/integrations/social/x?code=raw-code',
          },
        },
      },
    });

    expect(frame.data.payload.message).toBe(
      'slow click on /posts?access_token=[REDACTED]&keep=1'
    );
    expect(frame.data.payload.data.url).toBe(
      'https://app.example.test/integrations/social/x?token=[REDACTED]&keep=1'
    );
    expect(frame.data.payload.data.route).toBe(
      '/integrations/social/x?code=[REDACTED]'
    );
    expect(JSON.stringify(frame)).not.toContain('raw-token');
    expect(JSON.stringify(frame)).not.toContain('raw-code');
  });

  it('redacts platform tokens and inline secrets from replay console frames', () => {
    const frame = scrubReplayEvent({
      type: 5,
      timestamp: 4,
      data: {
        tag: 'breadcrumb',
        payload: {
          category: 'console',
          message: 'created key pm_live_abc123456789',
          data: {
            arguments: ['created key pm_live_abc123456789', 'token=raw-secret'],
          },
        },
      },
    });

    expect(frame.data.payload.message).not.toContain('pm_live_abc123456789');
    expect(frame.data.payload.data.arguments[0]).not.toContain(
      'pm_live_abc123456789'
    );
    expect(frame.data.payload.data.arguments[1]).not.toContain('raw-secret');
    expect(frame.data.payload.data.arguments[1]).toContain('[REDACTED]');
  });

  it('leaves replay text without URL secrets untouched', () => {
    const frame = scrubReplayEvent({
      type: 5,
      timestamp: 3,
      data: {
        tag: 'breadcrumb',
        payload: {
          category: 'console',
          message: 'why? because the request failed',
          data: { arguments: ['plain text', 'keep=1'] },
        },
      },
    });

    expect(frame.data.payload.message).toBe(
      'why? because the request failed'
    );
    expect(frame.data.payload.data.arguments).toEqual([
      'plain text',
      'keep=1',
    ]);
  });

  it('reduces absolute URLs in replay messages and console arguments to the origin', () => {
    const frame = scrubReplayEvent({
      type: 5,
      timestamp: 5,
      data: {
        tag: 'breadcrumb',
        payload: {
          category: 'console',
          message:
            'failed https://cdn.example.test/reset/secret-token?email=user@example.test',
          data: {
            arguments: [
              'failed https://cdn.example.test/reset/secret-token?email=user@example.test',
              'token=raw-console-secret',
              'slow click on /posts?access_token=raw-slow-token&keep=1',
            ],
          },
        },
      },
    });

    expect(frame.data.payload.message).toBe('failed https://cdn.example.test');
    expect(frame.data.payload.data.arguments).toEqual([
      'failed https://cdn.example.test',
      'token=[REDACTED]',
      'slow click on /posts?access_token=[REDACTED]&keep=1',
    ]);
    expect(JSON.stringify(frame)).not.toContain('secret-token');
    expect(JSON.stringify(frame)).not.toContain('user@example.test');
    expect(JSON.stringify(frame)).not.toContain('raw-console-secret');
    expect(JSON.stringify(frame)).not.toContain('raw-slow-token');
  });

  it('redacts signed asset query credentials across structured URL fields', () => {
    const azureUrl =
      'https://acct.blob.core.windows.net/container/clip.mp4?sv=2022-11-02&se=2027-01-01&sp=r&sr=b&skoid=oid&sig=azureSecretSig&keep=1';
    const genericUrl =
      'https://cdn.example.test/clip.mp4?sig=genericSecretSig&key=genericSecretKey&exp=123&keep=1';
    const expectedAzure =
      'https://acct.blob.core.windows.net/container/clip.mp4?sv=2022-11-02&se=[REDACTED]&sp=[REDACTED]&sr=[REDACTED]&skoid=[REDACTED]&sig=[REDACTED]&keep=1';
    const expectedGeneric =
      'https://cdn.example.test/clip.mp4?sig=[REDACTED]&key=[REDACTED]&exp=123&keep=1';

    const event = scrubEvent({
      request: {
        url: azureUrl,
        headers: { referer: genericUrl },
      },
      contexts: {
        trace: {
          data: { 'http.url': azureUrl, 'url.full': genericUrl },
        },
      },
      spans: [
        {
          span_id: 'span-1',
          data: { 'http.target': genericUrl, 'url.full': azureUrl },
        },
      ],
    });
    const breadcrumb = scrubBreadcrumb({
      data: {
        url: azureUrl,
        from: genericUrl,
        to: azureUrl,
        route: genericUrl,
      },
    });
    const log = scrubLog({
      level: 'error',
      message: `signed asset failed ${azureUrl}`,
      attributes: {
        'http.url': azureUrl,
        'url.full': genericUrl,
      },
    });

    expect(event.request.url).toBe(expectedAzure);
    expect(event.request.headers.referer).toBe(expectedGeneric);
    expect(event.contexts.trace.data['http.url']).toBe(expectedAzure);
    expect(event.contexts.trace.data['url.full']).toBe(expectedGeneric);
    expect(event.spans[0].data['http.target']).toBe(expectedGeneric);
    expect(event.spans[0].data['url.full']).toBe(expectedAzure);
    expect(breadcrumb.data).toEqual({
      url: expectedAzure,
      from: expectedGeneric,
      to: expectedAzure,
      route: expectedGeneric,
    });
    expect(log.message).toBe('signed asset failed https://acct.blob.core.windows.net');
    expect(log.attributes['http.url']).toBe(expectedAzure);
    expect(log.attributes['url.full']).toBe(expectedGeneric);
    expect(JSON.stringify({ event, breadcrumb, log })).not.toContain('Secret');
  });

  it('redacts signed asset query credentials in replay URL fields', () => {
    const azureUrl =
      'https://acct.blob.core.windows.net/container/clip.mp4?se=2027-01-01&sp=r&sr=b&skoid=oid&sig=azureSecretSig&keep=1';
    const genericUrl =
      'https://cdn.example.test/clip.mp4?sig=genericSecretSig&key=genericSecretKey&exp=123&keep=1';
    const expectedAzure =
      'https://acct.blob.core.windows.net/container/clip.mp4?se=[REDACTED]&sp=[REDACTED]&sr=[REDACTED]&skoid=[REDACTED]&sig=[REDACTED]&keep=1';
    const expectedGeneric =
      'https://cdn.example.test/clip.mp4?sig=[REDACTED]&key=[REDACTED]&exp=123&keep=1';

    const navigation = scrubReplayEvent({
      type: 5,
      timestamp: 6,
      data: {
        tag: 'performanceSpan',
        payload: {
          op: 'navigation.push',
          description: azureUrl,
          name: genericUrl,
          startTimestamp: 1,
          endTimestamp: 1,
          data: { previous: genericUrl },
        },
      },
    });
    const resource = scrubReplayEvent({
      type: 5,
      timestamp: 7,
      data: {
        tag: 'performanceSpan',
        payload: {
          op: 'resource.fetch',
          description: genericUrl,
          name: azureUrl,
          startTimestamp: 1,
          endTimestamp: 1,
        },
      },
    });
    const breadcrumb = scrubReplayEvent({
      type: 5,
      timestamp: 8,
      data: {
        tag: 'breadcrumb',
        payload: {
          category: 'navigation',
          message: `visited ${azureUrl}`,
          data: {
            url: azureUrl,
            from: genericUrl,
            to: azureUrl,
            previous: genericUrl,
            route: genericUrl,
          },
        },
      },
    });

    expect(navigation.data.payload.description).toBe(expectedAzure);
    expect(navigation.data.payload.name).toBe(expectedGeneric);
    expect(navigation.data.payload.data.previous).toBe(expectedGeneric);
    expect(resource.data.payload.description).toBe(expectedGeneric);
    expect(resource.data.payload.name).toBe(expectedAzure);
    expect(breadcrumb.data.payload.message).toBe(
      'visited https://acct.blob.core.windows.net'
    );
    expect(breadcrumb.data.payload.data).toEqual({
      url: expectedAzure,
      from: expectedGeneric,
      to: expectedAzure,
      previous: expectedGeneric,
      route: expectedGeneric,
    });
    expect(JSON.stringify({ navigation, resource, breadcrumb })).not.toContain(
      'Secret'
    );
  });
});
