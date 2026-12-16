import { describe, expect, it } from 'vitest';
import {
  serializeChannelCredentials,
  serializeDirectChannelCredentials,
  serializeExtensionCookieCredentials,
  serializeStagedConnectCode,
} from './channel-credentials';

const fields = [
  {
    key: 'apiKey',
    label: 'API key',
    validation: `/^.{3,}$/`,
  },
];

const decode = (code: string) =>
  JSON.parse(Buffer.from(code, 'base64').toString('utf8'));

describe('channel credential serialization', () => {
  it('preserves non-ASCII credentials byte-for-byte through base64', () => {
    const credentials = { apiKey: '密码🔐' };

    const code = serializeDirectChannelCredentials(fields, credentials);

    expect(decode(code)).toEqual(credentials);
  });

  it('preserves a plus sign that a URL query would have turned into a space', () => {
    const code = serializeDirectChannelCredentials(fields, {
      apiKey: 'key+with+plus',
    });

    expect(decode(code)).toEqual({ apiKey: 'key+with+plus' });
  });

  it('rejects a credential that fails the provider field validation', () => {
    expect(() =>
      serializeDirectChannelCredentials(fields, { apiKey: 'ab' })
    ).toThrow('API key is invalid');
  });

  it('rejects unknown and missing fields', () => {
    expect(() =>
      serializeDirectChannelCredentials(fields, {
        apiKey: 'valid-key',
        extra: 'not-allowed',
      })
    ).toThrow('Invalid credentials');

    expect(() => serializeDirectChannelCredentials(fields, {})).toThrow(
      'API key is invalid'
    );
  });

  it('rejects non-string values and malformed field definitions', () => {
    expect(() =>
      serializeDirectChannelCredentials(fields, { apiKey: 123456 })
    ).toThrow('API key is invalid');

    expect(() =>
      serializeDirectChannelCredentials(
        [{ key: 'broken', label: 'Broken', validation: 'not-a-regex' }],
        { broken: 'value' }
      )
    ).toThrow('Invalid credential validation');
  });

  it('serializes browser-extension cookies, limiting keys to the declared names', () => {
    const code = serializeExtensionCookieCredentials(
      ['client_id', 'auth_token'],
      { client_id: 'client-1', auth_token: 'cookie+value=密码' }
    );

    expect(decode(code)).toEqual({
      client_id: 'client-1',
      auth_token: 'cookie+value=密码',
    });

    expect(() =>
      serializeExtensionCookieCredentials(['client_id'], {
        client_id: 'client-1',
        unexpected: 'cookie',
      })
    ).toThrow('Invalid credentials');
  });

  it('stages a web3 connect code verbatim (agent key / Neynar payload)', () => {
    expect(serializeStagedConnectCode({ code: 'moltbook+key=密码' })).toBe(
      'moltbook+key=密码'
    );
    const neynar = Buffer.from(
      JSON.stringify({ fid: 1, signer_uuid: 'signer-1' }),
      'utf8'
    ).toString('base64');
    expect(serializeStagedConnectCode({ code: neynar })).toBe(neynar);
  });

  it('rejects malformed staged connect codes', () => {
    expect(() => serializeStagedConnectCode({})).toThrow('Invalid credentials');
    expect(() =>
      serializeStagedConnectCode({ code: 'key', extra: 'nope' })
    ).toThrow('Invalid credentials');
    expect(() => serializeStagedConnectCode({ code: 123 })).toThrow(
      'Code is invalid'
    );
    expect(() => serializeStagedConnectCode({ code: '' })).toThrow(
      'Code is invalid'
    );
    expect(() => serializeStagedConnectCode({ code: 'x'.repeat(8193) })).toThrow(
      'Code is invalid'
    );
  });

  it('selects the provider credential kind', async () => {
    await expect(
      serializeChannelCredentials(
        {
          usesStagedConnectCode: true,
        },
        { code: 'staged+secret=密码' }
      )
    ).resolves.toBe('staged+secret=密码');

    await expect(
      serializeChannelCredentials(
        {
          customFields: async () => fields,
        },
        { apiKey: 'valid-key' }
      )
    ).resolves.toBeTypeOf('string');

    await expect(
      serializeChannelCredentials(
        {
          isChromeExtension: true,
          extensionCookies: [{ name: 'auth_token' }],
        },
        { auth_token: 'token' }
      )
    ).resolves.toBeTypeOf('string');

    await expect(
      serializeChannelCredentials({}, { apiKey: 'valid-key' })
    ).rejects.toThrow('Integration does not accept direct credentials');
  });
});
