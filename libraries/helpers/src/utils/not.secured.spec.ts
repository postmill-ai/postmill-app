import { describe, expect, it } from 'vitest';
import {
  isNotSecuredDev,
  shouldFailFastOnFatalConfiguration,
} from './not.secured';

describe('isNotSecuredDev', () => {
  it('relaxes only in development when NOT_SECURED is set', () => {
    expect(
      isNotSecuredDev({ NODE_ENV: 'development', NOT_SECURED: 'true' })
    ).toBe(true);
  });

  it('accepts the explicit boolean spellings true and 1', () => {
    expect(
      isNotSecuredDev({ NODE_ENV: 'development', NOT_SECURED: 'TRUE' })
    ).toBe(true);
    expect(
      isNotSecuredDev({ NODE_ENV: 'development', NOT_SECURED: '1' })
    ).toBe(true);
  });

  it('does not relax when NOT_SECURED is false or 0', () => {
    expect(
      isNotSecuredDev({ NODE_ENV: 'development', NOT_SECURED: 'false' })
    ).toBe(false);
    expect(
      isNotSecuredDev({ NODE_ENV: 'development', NOT_SECURED: '0' })
    ).toBe(false);
  });

  it('does not relax in production even when NOT_SECURED is set', () => {
    expect(
      isNotSecuredDev({ NODE_ENV: 'production', NOT_SECURED: 'true' })
    ).toBe(false);
  });

  it('does not relax outside development when NODE_ENV is unset', () => {
    expect(isNotSecuredDev({ NOT_SECURED: 'true' })).toBe(false);
  });

  it('stays strict when NOT_SECURED is unset', () => {
    expect(isNotSecuredDev({ NODE_ENV: 'development' })).toBe(false);
  });
});

describe('shouldFailFastOnFatalConfiguration', () => {
  it('fails a production boot even when NOT_SECURED is set', () => {
    expect(
      shouldFailFastOnFatalConfiguration({
        NODE_ENV: 'production',
        NOT_SECURED: 'true',
      })
    ).toBe(true);
  });

  it('does not fail a development boot without CONFIG_CHECK_STRICT', () => {
    expect(
      shouldFailFastOnFatalConfiguration({
        NODE_ENV: 'development',
        NOT_SECURED: 'true',
      })
    ).toBe(false);
  });

  it('keeps CONFIG_CHECK_STRICT fatal in development', () => {
    expect(
      shouldFailFastOnFatalConfiguration({
        NODE_ENV: 'development',
        NOT_SECURED: 'true',
        CONFIG_CHECK_STRICT: 'true',
      })
    ).toBe(true);
  });

  it('accepts the explicit boolean spellings true and 1 for CONFIG_CHECK_STRICT', () => {
    expect(
      shouldFailFastOnFatalConfiguration({
        NODE_ENV: 'development',
        CONFIG_CHECK_STRICT: 'TRUE',
      })
    ).toBe(true);
    expect(
      shouldFailFastOnFatalConfiguration({
        NODE_ENV: 'development',
        CONFIG_CHECK_STRICT: '1',
      })
    ).toBe(true);
  });

  it('leaves strict mode off when CONFIG_CHECK_STRICT is false or 0 in development', () => {
    expect(
      shouldFailFastOnFatalConfiguration({
        NODE_ENV: 'development',
        CONFIG_CHECK_STRICT: 'false',
      })
    ).toBe(false);
    expect(
      shouldFailFastOnFatalConfiguration({
        NODE_ENV: 'development',
        CONFIG_CHECK_STRICT: '0',
      })
    ).toBe(false);
  });

  it('does not make non-production environments fatal by default', () => {
    expect(
      shouldFailFastOnFatalConfiguration({
        NODE_ENV: 'staging',
        NOT_SECURED: 'true',
      })
    ).toBe(false);
  });
});
