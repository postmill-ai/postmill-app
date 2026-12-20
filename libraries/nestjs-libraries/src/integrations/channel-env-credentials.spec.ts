import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  getEnvClientInfo,
  isEnvEnabled,
  getEnvEnabledIdentifiers,
  isTokenOnlyChannel,
  isIdOnlyChannel,
} from './channel-env-credentials';

describe('channel-env-credentials', () => {
  const saved: Record<string, string | undefined> = {};
  const keys = [
    'LINKEDIN_CLIENT_ID',
    'LINKEDIN_CLIENT_SECRET',
    'TELEGRAM_TOKEN',
    'VK_ID',
    'X_API_KEY',
    'X_API_SECRET',
    'FACEBOOK_APP_ID',
    'FACEBOOK_APP_SECRET',
    'FACEBOOK_CONFIG_ID',
    'DISCORD_CLIENT_ID',
    'DISCORD_CLIENT_SECRET',
    'DISCORD_BOT_TOKEN',
    // No channel mapping consumes these (generic OIDC login does); they must
    // never platform-enable a channel.
    'POSTMILL_OAUTH_CLIENT_ID',
    'POSTMILL_OAUTH_CLIENT_SECRET',
  ];

  beforeEach(() => {
    for (const k of keys) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('returns undefined when the env var is unset', () => {
    expect(getEnvClientInfo('linkedin')).toBeUndefined();
    expect(isEnvEnabled('linkedin')).toBe(false);
  });

  it('resolves a client id/secret pair', () => {
    process.env.LINKEDIN_CLIENT_ID = 'cid';
    process.env.LINKEDIN_CLIENT_SECRET = 'csecret';
    expect(getEnvClientInfo('linkedin')).toEqual({
      client_id: 'cid',
      client_secret: 'csecret',
      instanceUrl: '',
    });
    expect(isEnvEnabled('linkedin')).toBe(true);
  });

  it('linkedin-page reads its OWN env pair (dedicated CMA-only app), never LINKEDIN_*', () => {
    process.env.LINKEDIN_CLIENT_ID = 'personal-cid';
    process.env.LINKEDIN_CLIENT_SECRET = 'personal-csecret';
    expect(getEnvClientInfo('linkedin-page')).toBeUndefined();
    expect(isEnvEnabled('linkedin-page')).toBe(false);

    process.env.LINKEDIN_PAGE_CLIENT_ID = 'page-cid';
    process.env.LINKEDIN_PAGE_CLIENT_SECRET = 'page-csecret';
    expect(getEnvClientInfo('linkedin-page')?.client_id).toBe('page-cid');
  });

  it('requires both halves of a pair (incomplete = undefined)', () => {
    process.env.X_API_KEY = 'only-key';
    expect(getEnvClientInfo('x')).toBeUndefined();
  });

  it('treats token-only providers as a token, not a client id', () => {
    process.env.TELEGRAM_TOKEN = 'bot-token';
    expect(getEnvClientInfo('telegram')).toEqual({
      client_id: '',
      client_secret: '',
      instanceUrl: '',
      token: 'bot-token',
    });
    expect(isEnvEnabled('telegram')).toBe(true);
  });

  it('allows id-only providers (vk) with no secret', () => {
    process.env.VK_ID = 'vkid';
    expect(getEnvClientInfo('vk')).toEqual({
      client_id: 'vkid',
      client_secret: '',
      instanceUrl: '',
    });
  });

  it('identifies token-only channels', () => {
    expect(isTokenOnlyChannel('telegram')).toBe(true);
    expect(isTokenOnlyChannel('line')).toBe(true);
    expect(isTokenOnlyChannel('facebook')).toBe(false);
    expect(isTokenOnlyChannel('wrapcast')).toBe(false);
    expect(isTokenOnlyChannel('unknown')).toBe(false);
  });

  it('identifies id-only OAuth channels without confusing token-only ones', () => {
    expect(isIdOnlyChannel('vk')).toBe(true);
    expect(isIdOnlyChannel('whop')).toBe(true);
    expect(isIdOnlyChannel('telegram')).toBe(false);
    expect(isIdOnlyChannel('line')).toBe(false);
    expect(isIdOnlyChannel('facebook')).toBe(false);
    expect(isIdOnlyChannel('unknown')).toBe(false);
  });

  it('returns undefined for unmapped providers', () => {
    expect(getEnvClientInfo('bluesky')).toBeUndefined();
  });

  it('oauth_custom is not a channel mapping (POSTMILL_OAUTH_* belongs to generic OIDC login)', () => {
    process.env.POSTMILL_OAUTH_CLIENT_ID = 'oidc-id';
    process.env.POSTMILL_OAUTH_CLIENT_SECRET = 'oidc-secret';
    expect(getEnvClientInfo('oauth_custom')).toBeUndefined();
    expect(isEnvEnabled('oauth_custom')).toBe(false);
    expect(getEnvEnabledIdentifiers()).not.toContain('oauth_custom');
  });

  it('lists only env-enabled identifiers', () => {
    process.env.TELEGRAM_TOKEN = 'bot-token';
    process.env.VK_ID = 'vkid';
    const ids = getEnvEnabledIdentifiers();
    expect(ids).toContain('telegram');
    expect(ids).toContain('vk');
    expect(ids).not.toContain('linkedin');
  });

  it('surfaces FACEBOOK_CONFIG_ID as configId for facebook and instagram (FBfB)', () => {
    process.env.FACEBOOK_APP_ID = 'fb-app';
    process.env.FACEBOOK_APP_SECRET = 'fb-secret';
    process.env.FACEBOOK_CONFIG_ID = 'fb-config-123';
    expect(getEnvClientInfo('facebook')).toEqual({
      client_id: 'fb-app',
      client_secret: 'fb-secret',
      instanceUrl: '',
      configId: 'fb-config-123',
    });
    expect(getEnvClientInfo('instagram')?.configId).toBe('fb-config-123');
  });

  it('omits configId when FACEBOOK_CONFIG_ID is unset (classic Facebook Login)', () => {
    process.env.FACEBOOK_APP_ID = 'fb-app';
    process.env.FACEBOOK_APP_SECRET = 'fb-secret';
    const info = getEnvClientInfo('facebook');
    expect(info?.client_id).toBe('fb-app');
    expect(info).not.toHaveProperty('configId');
  });

  it('carries DISCORD_BOT_TOKEN as token alongside the client pair', () => {
    process.env.DISCORD_CLIENT_ID = 'dc-id';
    process.env.DISCORD_CLIENT_SECRET = 'dc-secret';
    process.env.DISCORD_BOT_TOKEN = 'dc-bot';
    expect(getEnvClientInfo('discord')).toEqual({
      client_id: 'dc-id',
      client_secret: 'dc-secret',
      instanceUrl: '',
      token: 'dc-bot',
    });
  });

  it('omits token when DISCORD_BOT_TOKEN is unset', () => {
    process.env.DISCORD_CLIENT_ID = 'dc-id';
    process.env.DISCORD_CLIENT_SECRET = 'dc-secret';
    const info = getEnvClientInfo('discord');
    expect(info?.client_id).toBe('dc-id');
    expect(info).not.toHaveProperty('token');
  });
});
