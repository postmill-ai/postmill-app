import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { TokenExchangeDto } from '@postmill-ai/nestjs-libraries/dtos/oauth/token-exchange.dto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service', () => ({
  OAuthService: class {},
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service', () => ({
  RolesService: class {},
}));

import { OAuthAuthorizedController, OAuthController } from './oauth.controller';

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

describe('OAuthAuthorizedController.approveOrDeny', () => {
  const app = {
    id: 'app-1',
    redirectUrl: 'https://client.example/callback',
  };
  const org = { id: 'org-1' } as any;

  const makeController = (effective: unknown) => {
    const oauthService = {
      validateAuthorizationRequest: vi.fn().mockResolvedValue(app),
      createAuthorizationCode: vi.fn().mockResolvedValue('code-1'),
    };
    const rolesService = {
      getEffectivePermissions: vi.fn().mockResolvedValue(effective),
    };
    const controller = new OAuthAuthorizedController(
      oauthService as any,
      rolesService as any,
    );
    return { controller, oauthService, rolesService };
  };

  const approveBody = (scope: string) => ({
    client_id: 'client-1',
    action: 'approve' as const,
    redirect_uri: app.redirectUrl,
    code_challenge: 'challenge-1',
    code_challenge_method: 'S256' as const,
    scope,
  });

  it('trims a viewer-organized write scope before persisting the authorization code', async () => {
    const { controller, oauthService, rolesService } = makeController({
      role: 'viewer',
      isSystem: true,
      permissions: ['posts:read'],
    });

    await controller.approveOrDeny(
      approveBody('mcp:read mcp:posts:write'),
      { id: 'user-viewer', isSuperAdmin: false } as any,
      org,
    );

    expect(rolesService.getEffectivePermissions).toHaveBeenCalledWith(
      'org-1',
      'user-viewer',
    );
    expect(oauthService.createAuthorizationCode).toHaveBeenCalledWith(
      'app-1',
      'user-viewer',
      'org-1',
      expect.objectContaining({ scope: 'mcp:read' }),
    );
  });

  it('keeps mcp:posts:write for a system owner', async () => {
    const { controller, oauthService } = makeController({
      role: 'owner',
      isSystem: true,
      permissions: ['posts:manage'],
    });

    await controller.approveOrDeny(
      approveBody('mcp:read mcp:posts:write'),
      { id: 'user-owner', isSuperAdmin: false } as any,
      org,
    );

    expect(oauthService.createAuthorizationCode).toHaveBeenCalledWith(
      'app-1',
      'user-owner',
      'org-1',
      expect.objectContaining({ scope: 'mcp:read mcp:posts:write' }),
    );
  });

  it('never persists an unenforced mcp:admin scope', async () => {
    const { controller, oauthService } = makeController({
      role: 'owner',
      isSystem: true,
      permissions: ['posts:manage'],
    });

    await controller.approveOrDeny(
      approveBody('mcp:admin mcp:posts:write'),
      { id: 'user-owner', isSuperAdmin: false } as any,
      org,
    );

    const persisted = oauthService.createAuthorizationCode.mock.calls[0][3].scope;
    expect(persisted).not.toContain('mcp:admin');
    expect(persisted).toContain('mcp:posts:write');
    expect(persisted).toContain('mcp:read');
  });

  it('fails closed when the approving user has no enabled membership', async () => {
    const { controller, oauthService } = makeController(null);

    await expect(
      controller.approveOrDeny(
        approveBody('mcp:read mcp:posts:write'),
        { id: 'user-removed', isSuperAdmin: false } as any,
        org,
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(oauthService.createAuthorizationCode).not.toHaveBeenCalled();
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
