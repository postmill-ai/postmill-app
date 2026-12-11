import { describe, it, expect, vi } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { DiscordProvider } from './social.adapter';

const installMediaPorts = () =>
  setSocialFetchPorts({
    safeFetch: vi.fn(async () => new Response(Buffer.from('png-bytes'))),
  } as any);

describe('DiscordProvider.analytics', () => {
  it('logs a warning and returns [] when the fetch throws', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => {
      throw new Error('boom');
    });
    const warn = vi
      .spyOn((provider as any).logger, 'warn')
      .mockImplementation(() => undefined);

    const result = await provider.analytics('guild-id', 'token', 0, {
      token: 'bot-token',
    } as any);

    expect(result).toEqual([]);
    expect(warn).toHaveBeenCalledWith('Discord analytics failed');
    // Security 3AK: no token/body content in the logged message.
    const msg = warn.mock.calls[0]?.[0] as string;
    expect(msg).not.toContain('bot-token');
  });
});

describe('DiscordProvider media filenames', () => {
  const postDetails = [
    {
      id: 'p1',
      message: 'hello',
      media: [{ path: 'https://host/pic.png?x=1' }],
      settings: { channel: 'chan-1' },
    },
  ] as any;

  it('strips the query string from post attachment names', async () => {
    installMediaPorts();
    const provider = new DiscordProvider();
    let form: FormData | undefined;
    (provider as any).fetch = vi.fn(async (_url: string, init: any) => {
      form = init.body;
      return { json: async () => ({ id: 'msg-1' }) } as any;
    });

    await provider.post('guild-1', 'token', postDetails);

    const payload = JSON.parse(form!.get('payload_json') as string);
    expect(payload.attachments[0].filename).toBe('pic.png');
    expect((form!.get('files[0]') as File).name).toBe('pic.png');
  });

  it('strips the query string from comment attachment names', async () => {
    installMediaPorts();
    const provider = new DiscordProvider();
    let form: FormData | undefined;
    (provider as any).fetch = vi.fn(async (_url: string, init: any) => {
      form = init.body;
      return { json: async () => ({ id: 'comment-1' }) } as any;
    });

    await provider.comment(
      'guild-1',
      'msg-1',
      'last-comment',
      'token',
      postDetails,
      {} as any
    );

    const payload = JSON.parse(form!.get('payload_json') as string);
    expect(payload.attachments[0].filename).toBe('pic.png');
    expect((form!.get('files[0]') as File).name).toBe('pic.png');
  });
});

describe('DiscordProvider.authenticate', () => {
  const client = { client_id: 'id', client_secret: 'secret' } as any;

  it('throws the provider reason when the token exchange fails', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({
        error: 'invalid_grant',
        error_description: 'Invalid "redirect_uri" in request.',
      }),
    }));

    await expect(
      provider.authenticate({ code: 'x', codeVerifier: 'y' }, client)
    ).rejects.toThrow(
      'Discord token exchange failed: Invalid "redirect_uri" in request.'
    );
  });

  it('throws an actionable error when no server was selected (no guild in token response)', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({
        access_token: 'at',
        expires_in: 3600,
        refresh_token: 'rt',
        scope: 'identify guilds',
      }),
    }));

    await expect(
      provider.authenticate({ code: 'x', codeVerifier: 'y' }, client)
    ).rejects.toThrow('No Discord server was selected');
  });
});
