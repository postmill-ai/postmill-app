import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SlackProvider } from './social.adapter';

const jsonResponse = (body: Record<string, unknown>) =>
  ({
    json: async () => body,
  }) as Response;

// Slack echoes the granted scopes comma-separated; grant exactly what the
// adapter requires so this stays valid when the scope list changes.
const SLACK_SCOPES = new SlackProvider().scopes.join(',');

const successfulOauth = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  access_token: 'xoxb-secret-token',
  team: { id: 'T123' },
  bot_user_id: 'B123',
  scope: SLACK_SCOPES,
  ...overrides,
});

beforeEach(() => {
  vi.stubEnv('FRONTEND_URL', 'https://app.postmill.example');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('SlackProvider.authenticate', () => {
  it('returns an authorization error when the code exchange is rejected', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(jsonResponse({ ok: false, error: 'invalid_code' }));

    await expect(
      provider.authenticate({ code: 'expired', codeVerifier: 'v' }),
    ).resolves.toBe('Slack authorization failed: invalid_code');

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns an authorization error when users.info fails', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(jsonResponse(successfulOauth()))
      .mockResolvedValueOnce(
        jsonResponse({ ok: false, error: 'user_not_found' }),
      );

    const result = await provider.authenticate({
      code: 'code',
      codeVerifier: 'v',
    });

    expect(result).toBe('Slack authorization failed: user_not_found');
    expect(result).not.toContain('xoxb-secret-token');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns a clear error for a malformed success response', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      jsonResponse(successfulOauth({ team: undefined })),
    );

    await expect(
      provider.authenticate({ code: 'code', codeVerifier: 'v' }),
    ).resolves.toBe('Slack authorization failed: invalid_response');
  });

  it('returns the connected account for a successful exchange', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch')
      .mockResolvedValueOnce(jsonResponse(successfulOauth()))
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          user: {
            name: 'slackbot',
            real_name: 'Slack Bot',
            profile: { image_original: 'https://ex.com/pic.jpg' },
          },
        }),
      );

    await expect(
      provider.authenticate({ code: 'code', codeVerifier: 'v' }),
    ).resolves.toEqual({
      id: 'T123',
      name: 'Slack Bot',
      accessToken: 'xoxb-secret-token',
      refreshToken: 'null',
      expiresIn: expect.any(Number),
      picture: 'https://ex.com/pic.jpg',
      username: 'slackbot',
    });
  });
});

describe('SlackProvider.fetchComments', () => {
  it('throws for an HTTP-200 API error payload', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ ok: false, error: 'invalid_auth' }),
    } as Response);

    await expect(
      provider.fetchComments('channel', 'token', 'post-id', undefined, {} as any),
    ).rejects.toThrow('Slack comment fetch failed');
  });

  it('returns an empty result for a successful response with no replies', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ ok: true, messages: [] }),
    } as Response);

    await expect(
      provider.fetchComments('channel', 'token', 'post-id', undefined, {} as any),
    ).resolves.toEqual({ comments: [], nextCursor: undefined });
  });
});
