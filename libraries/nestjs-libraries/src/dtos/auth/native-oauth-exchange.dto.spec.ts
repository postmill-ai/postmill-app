import { describe, it, expect } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { NativeOAuthExchangeDto } from './native-oauth-exchange.dto';

const VALID_VERIFIER = 'verifier-'.padEnd(64, 'a');

describe('NativeOAuthExchangeDto', () => {
  it('accepts a valid PKCE native exchange body', async () => {
    const dto = plainToInstance(NativeOAuthExchangeDto, {
      code: 'auth-code',
      redirect_uri: 'https://app.example.com/mobile-callback',
      state: 'postmill:google:abcdefghijklmnop',
      code_verifier: VALID_VERIFIER,
    });
    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('accepts the legacy native body without a code_verifier', async () => {
    const dto = plainToInstance(NativeOAuthExchangeDto, {
      code: 'auth-code',
      redirect_uri: '',
      state: 'postmill:google:abcdefghijklmnop',
    });
    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('requires an authorization code', async () => {
    const dto = plainToInstance(NativeOAuthExchangeDto, {
      redirect_uri: 'https://app.example.com/mobile-callback',
      state: 'postmill:google:abcdefghijklmnop',
    });
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toContain('code');
  });

  it.each([
    ['too short', 'a'.repeat(42)],
    ['too long', 'a'.repeat(129)],
    ['disallowed characters', 'not valid!'.padEnd(43, 'a')],
  ])('rejects a code_verifier that is %s', async (_label, code_verifier) => {
    const dto = plainToInstance(NativeOAuthExchangeDto, {
      code: 'auth-code',
      code_verifier,
    });
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toContain('code_verifier');
  });

  it('rejects an array code_verifier', async () => {
    const dto = plainToInstance(NativeOAuthExchangeDto, {
      code: 'auth-code',
      code_verifier: ['a', 'b'],
    });
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toContain('code_verifier');
  });

  it('rejects unknown fields under the whitelist pipe', async () => {
    const dto = plainToInstance(NativeOAuthExchangeDto, {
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
