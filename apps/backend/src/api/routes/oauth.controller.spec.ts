import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { TokenExchangeDto } from '@postmill-ai/nestjs-libraries/dtos/oauth/token-exchange.dto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service', () => ({
  OAuthService: class {},
}));

import { OAuthController } from './oauth.controller';

describe('OAuthController.token', () => {
  let oauthService: {
    exchangeCodeForToken: ReturnType<typeof vi.fn>;
    refreshAccessToken: ReturnType<typeof vi.fn>;
  };
  let controller: OAuthController;

  beforeEach(() => {
    oauthService = {
      exchangeCodeForToken: vi.fn().mockResolvedValue({ access_token: 'access' }),
      refreshAccessToken: vi.fn().mockResolvedValue({ access_token: 'renewed' }),
    };
    controller = new OAuthController(oauthService as any);
  });

  it('exchanges an authorization code with the existing options', async () => {
    const body = {
      grant_type: 'authorization_code',
      code: 'code-1',
      client_id: 'client-1',
      client_secret: 'secret-1',
      redirect_uri: 'https://client.example/callback',
      code_verifier: 'verifier-1',
      scope: 'mcp:read',
    };

    await expect(controller.token(body)).resolves.toEqual({ access_token: 'access' });
    expect(oauthService.exchangeCodeForToken).toHaveBeenCalledWith(
      'code-1',
      'client-1',
      'secret-1',
      {
        redirectUri: 'https://client.example/callback',
        codeVerifier: 'verifier-1',
        scope: 'mcp:read',
      }
    );
    expect(oauthService.refreshAccessToken).not.toHaveBeenCalled();
  });

  it('redeems a refresh token through the refresh service', async () => {
    const body = {
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      client_id: 'client-1',
      client_secret: 'secret-1',
    };

    await expect(controller.token(body)).resolves.toEqual({ access_token: 'renewed' });
    expect(oauthService.refreshAccessToken).toHaveBeenCalledWith(
      'refresh-1',
      'client-1',
      'secret-1'
    );
    expect(oauthService.exchangeCodeForToken).not.toHaveBeenCalled();
  });

  it('retains the OAuth error for unsupported grant types', async () => {
    await expect(
      controller.token({
        grant_type: 'client_credentials',
        client_id: 'client-1',
        client_secret: 'secret-1',
      })
    ).rejects.toMatchObject({
      status: 400,
      response: { error: 'unsupported_grant_type' },
    });
  });
});

describe('OAuthController.authorize', () => {
  it('rejects an array state query parameter before validating the client', async () => {
    const oauthService = { validateAuthorizationRequest: vi.fn() };
    const controller = new OAuthController(oauthService as any);

    await expect(
      controller.authorize({
        client_id: 'client-1',
        response_type: 'code',
        state: ['a', 'b'],
      } as any)
    ).rejects.toMatchObject({ status: 400 });
    expect(oauthService.validateAuthorizationRequest).not.toHaveBeenCalled();
  });
});

describe('TokenExchangeDto', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  const transform = (value: object) =>
    pipe.transform(value, { type: 'body', metatype: TokenExchangeDto });

  it('accepts a standards-shaped refresh grant without an authorization code', async () => {
    await expect(
      transform({
        grant_type: 'refresh_token',
        refresh_token: 'refresh-1',
        client_id: 'client-1',
        client_secret: 'secret-1',
      })
    ).resolves.toMatchObject({ refresh_token: 'refresh-1' });
  });

  it.each([
    {
      grant_type: 'refresh_token',
      client_id: 'client-1',
      client_secret: 'secret-1',
    },
    {
      grant_type: 'authorization_code',
      client_id: 'client-1',
      client_secret: 'secret-1',
    },
  ])('requires the credential for $grant_type', async (body) => {
    await expect(transform(body)).rejects.toMatchObject({ status: 400 });
  });
});
