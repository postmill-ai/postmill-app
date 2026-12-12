import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { LemmyProvider } from './social.adapter';

const encodeCallback = (payload: Record<string, string>) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

beforeEach(() => {
  setSocialFetchPorts({
    safeFetch: vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
    })) as any,
    isSafePublicHttpsUrl: async () => true,
    getVpnDispatcher: () => undefined,
    ssrfSafeDispatcher: {},
    undiciFetch: vi.fn(),
    RefreshTokenError: Error,
    BadBodyError: Error,
    timer: (ms: number) => new Promise((r) => setTimeout(r, ms)),
    sharp: vi.fn(),
    readOrFetch: vi.fn(),
  } as any);
});

describe('LemmyProvider.authenticate (S-11)', () => {
  it('accepts a valid HTTPS service callback', async () => {
    const provider = new LemmyProvider();
    setSocialFetchPorts({
      safeFetch: vi.fn(async (url: string) => {
        if (url.includes('/api/v3/user/login')) {
          return { ok: true, status: 200, json: async () => ({ jwt: 'token' }) } as any;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            person_view: {
              person: { id: 1, name: 'user', display_name: 'User', avatar: '' },
            },
          }),
        } as any;
      }),
      isSafePublicHttpsUrl: async () => true,
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: {},
      undiciFetch: vi.fn(),
      RefreshTokenError: Error,
      BadBodyError: Error,
      timer: (ms: number) => new Promise((r) => setTimeout(r, ms)),
      sharp: vi.fn(),
      readOrFetch: vi.fn(),
    } as any);

    const result = await provider.authenticate({
      code: encodeCallback({
        service: 'https://lemmy.world',
        identifier: 'user',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });

    if (typeof result === 'string') {
      throw new Error(`Expected object, got: ${result}`);
    }
    expect(result.username).toBe('user');
  });

  it('rejects http: services', async () => {
    const provider = new LemmyProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        service: 'http://lemmy.world',
        identifier: 'user',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects localhost', async () => {
    const provider = new LemmyProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        service: 'https://localhost',
        identifier: 'user',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects literal IP addresses', async () => {
    const provider = new LemmyProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        service: 'https://10.0.0.1',
        identifier: 'user',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects malformed base64/JSON', async () => {
    const provider = new LemmyProvider();
    const result = await provider.authenticate({
      code: 'not-base64!!!',
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects missing required fields', async () => {
    const provider = new LemmyProvider();
    const result = await provider.authenticate({
      code: encodeCallback({ service: 'https://lemmy.world' } as any),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });
});

describe('LemmyProvider.checkValidity — cover picture types', () => {
  const check = (paths: string[]) =>
    new LemmyProvider().checkValidity(
      paths.length ? [paths.map((path) => ({ path }))] : []
    );

  it.each([
    'uploads/cover.png',
    'uploads/cover.jpg',
    'uploads/cover.jpeg',
    'uploads/cover.JPEG',
    'uploads/cover.gif',
    'uploads/cover.webp',
    'uploads/cover.avif',
    'https://cdn.example.com/cover.jpg?width=800&v=2',
  ])('accepts %s', async (path) => {
    await expect(check([path])).resolves.toBe(true);
  });

  it('rejects a non-image attachment', async () => {
    await expect(check(['uploads/clip.mp4'])).resolves.toBe(
      'You can set only one picture for a cover'
    );
  });

  it.each(['uploads/cover.bmp', 'uploads/cover.tiff'])(
    'rejects %s, which pict-rs cannot process',
    async (path) => {
      await expect(check([path])).resolves.toBe(
        'You can set only one picture for a cover'
      );
    }
  );

  it('rejects a path without an image extension', async () => {
    await expect(check(['uploads/cover'])).resolves.toBe(
      'You can set only one picture for a cover'
    );
  });

  it('accepts a post without media', async () => {
    await expect(check([])).resolves.toBe(true);
  });
});

describe('LemmyProvider custom fields', () => {
  const parseValidation = (validation: string) => {
    const match = validation.match(/^\/(.*)\/([a-z]*)$/);
    if (!match) throw new Error(`Unparseable validation: ${validation}`);
    return new RegExp(match[1], match[2]);
  };

  it('accepts service URLs with top-level domains longer than six characters', async () => {
    const fields = await new LemmyProvider().customFields();
    const service = fields.find((field) => field.key === 'service')!;
    const regex = parseValidation(service.validation);

    expect(regex.test('https://lemmy.world')).toBe(true);
    expect(regex.test('https://lemmy.technology')).toBe(true);
    expect(regex.test('https://social.example.software')).toBe(true);
    expect(regex.test(`https://lemmy.${'a'.repeat(63)}`)).toBe(true);
    expect(regex.test(`https://lemmy.${'a'.repeat(64)}`)).toBe(false);
    expect(regex.test('not a url')).toBe(false);
  });
});
