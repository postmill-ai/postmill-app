import { describe, it, expect } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { OAuthExchangeDto } from './oauth-exchange.dto';

describe('OAuthExchangeDto', () => {
  it('accepts a browser OAuth exchange body', async () => {
    const dto = plainToInstance(OAuthExchangeDto, {
      code: 'auth-code',
      redirect_uri: 'https://app.example.com/integrations/social/youtube',
      state: 'postmill:google:abcdefghijklmnop',
    });
    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('accepts a body without redirect_uri or state', async () => {
    const dto = plainToInstance(OAuthExchangeDto, { code: 'auth-code' });
    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('requires a non-empty authorization code', async () => {
    for (const input of [{}, { code: '' }]) {
      const dto = plainToInstance(OAuthExchangeDto, input);
      const errors = await validate(dto);
      expect(errors.map((e) => e.property)).toContain('code');
    }
  });

  it('rejects non-string and oversized fields', async () => {
    const dto = plainToInstance(OAuthExchangeDto, {
      code: 'auth-code',
      redirect_uri: 'x'.repeat(2049),
      state: ['a', 'b'],
    });
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toEqual(
      expect.arrayContaining(['redirect_uri', 'state'])
    );
  });

  it('rejects unknown fields under the whitelist pipe', async () => {
    const dto = plainToInstance(OAuthExchangeDto, {
      code: 'auth-code',
      unknown_field: 'x',
    });
    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    expect(errors.map((e) => e.property)).toContain('unknown_field');
  });
});
