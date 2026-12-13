import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { OAuthRepository } from '@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.repository';
import { CreateOAuthAppDto } from '@postmill-ai/nestjs-libraries/dtos/oauth/create-oauth-app.dto';
import { UpdateOAuthAppDto } from '@postmill-ai/nestjs-libraries/dtos/oauth/update-oauth-app.dto';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import crypto from 'crypto';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';

@Injectable()
export class OAuthService {
  constructor(
    private _oauthRepository: OAuthRepository,
    private _fileService: FileService,
  ) {}

  private lookupHash(value: string) {
    return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
  }

  private matchesStoredSecret(stored: string, plain: string) {
    // sha256 lookup-hash only — the legacy deterministic-CBC comparison legs
    // were removed in v1.0.0.
    return stored === this.lookupHash(plain);
  }

  /**
   * A code may only be exchanged for an activated user with an enabled
   * membership in the authorization's own organization. Same rule as
   * `OAuthRepository.hasEnabledMembership`, re-checked at the token-issue
   * boundary so a disabled/removed member never gets a `pos_` token pair.
   */
  private hasEnabledMembership(auth: {
    organizationId: string;
    user: {
      activated: boolean;
      organizations: Array<{ organizationId: string; disabled: boolean }>;
    };
  }) {
    return (
      auth.user.activated &&
      auth.user.organizations.some(
        (membership) =>
          membership.organizationId === auth.organizationId &&
          !membership.disabled
      )
    );
  }

  async getApp(orgId: string) {
    const app = await this._oauthRepository.getAppByOrgId(orgId);
    if (!app) return false;
    const { clientSecret, ...rest } = app;
    return rest;
  }

  async createApp(orgId: string, dto: CreateOAuthAppDto) {
    const existing = await this._oauthRepository.getAppByOrgId(orgId);
    if (existing) {
      throw new HttpException(
        'You can only have one OAuth application per organization',
        HttpStatus.BAD_REQUEST
      );
    }

    if (dto.pictureId) {
      await this._fileService.assertFileAvailable(orgId, dto.pictureId);
    }

    const clientId = 'pca_' + makeId(32);
    const clientSecret = 'pcs_' + makeId(48);
    const encryptedSecret = this.lookupHash(clientSecret);

    const app = await this._oauthRepository.createApp(orgId, {
      name: dto.name,
      description: dto.description,
      pictureId: dto.pictureId,
      redirectUrl: dto.redirectUrl,
      clientId,
      clientSecret: encryptedSecret,
    });

    return { ...app, clientSecret };
  }

  async updateApp(orgId: string, dto: UpdateOAuthAppDto) {
    if (dto.pictureId) {
      await this._fileService.assertFileAvailable(orgId, dto.pictureId);
    }
    return this._oauthRepository.updateApp(orgId, {
      ...(dto.name && { name: dto.name }),
      ...(dto.description !== undefined && { description: dto.description }),
      ...(dto.pictureId !== undefined && { pictureId: dto.pictureId }),
      ...(dto.redirectUrl && { redirectUrl: dto.redirectUrl }),
    });
  }

  async deleteApp(orgId: string) {
    const app = await this._oauthRepository.getAppByOrgId(orgId);
    if (!app) {
      throw new HttpException('No OAuth app found', HttpStatus.NOT_FOUND);
    }
    await this._oauthRepository.revokeAllForApp(app.id);
    await this._oauthRepository.deleteApp(orgId);
    return { success: true };
  }

  async rotateSecret(orgId: string) {
    const app = await this._oauthRepository.getAppByOrgId(orgId);
    if (!app) {
      throw new HttpException('No OAuth app found', HttpStatus.NOT_FOUND);
    }

    const newSecret = 'pcs_' + makeId(48);
    const encrypted = this.lookupHash(newSecret);
    await this._oauthRepository.updateClientSecret(orgId, encrypted);
    return { clientSecret: newSecret };
  }

  async validateAuthorizationRequest(
    clientId: string,
    redirectUri?: string,
  ) {
    const app = await this._oauthRepository.getAppByClientId(clientId);
    if (!app) {
      throw new HttpException('Invalid client_id', HttpStatus.BAD_REQUEST);
    }

    // Exact redirect URI matching when supplied
    if (redirectUri && app.redirectUrl !== redirectUri) {
      throw new HttpException(
        { error: 'invalid_request', error_description: 'redirect_uri mismatch' },
        HttpStatus.BAD_REQUEST,
      );
    }

    return app;
  }

  async createAuthorizationCode(
    oauthAppId: string,
    userId: string,
    organizationId: string,
    options?: {
      redirectUri?: string;
      codeChallenge?: string;
      codeChallengeMethod?: string;
      scope?: string;
    },
  ) {
    const code = makeId(32);
    const encryptedCode = this.lookupHash(code);
    const codeExpiresAt = new Date(Date.now() + 10 * 60 * 1000);

    // PKCE is mandatory (v1.0.0): reject authorization requests without an
    // S256 code challenge — the legacy challenge-less grant was removed.
    if (!options?.codeChallenge || options.codeChallengeMethod !== 'S256') {
      throw new HttpException(
        { error: 'invalid_request', error_description: 'code_challenge with code_challenge_method=S256 is required' },
        HttpStatus.BAD_REQUEST,
      );
    }

    await this._oauthRepository.createAuthorization({
      oauthAppId,
      userId,
      organizationId,
      authorizationCode: encryptedCode,
      codeExpiresAt,
      redirectUri: options?.redirectUri,
      codeChallenge: options?.codeChallenge,
      codeChallengeMethod: options?.codeChallengeMethod || null,
      scope: options?.scope,
    });

    return code;
  }

  async exchangeCodeForToken(
    code: string,
    clientId: string,
    clientSecret: string,
    options?: {
      redirectUri?: string;
      codeVerifier?: string;
      scope?: string;
    },
  ) {
    const app = await this._oauthRepository.getAppByClientId(clientId);
    if (!app) {
      throw new HttpException(
        { error: 'invalid_client' },
        HttpStatus.UNAUTHORIZED
      );
    }

    if (!this.matchesStoredSecret(app.clientSecret, clientSecret)) {
      throw new HttpException(
        { error: 'invalid_client' },
        HttpStatus.UNAUTHORIZED
      );
    }

    const encryptedCode = this.lookupHash(code);
    const auth = await this._oauthRepository.findByCode(encryptedCode);
    // A code issued before the granting user was deactivated or their
    // membership disabled/removed must not mint tokens. The repository already
    // filters these out; re-check at the issue boundary (fail closed).
    if (
      !auth ||
      auth.oauthAppId !== app.id ||
      !this.hasEnabledMembership(auth)
    ) {
      throw new HttpException(
        { error: 'invalid_grant' },
        HttpStatus.BAD_REQUEST
      );
    }

    if (!auth.codeExpiresAt || new Date() > auth.codeExpiresAt) {
      throw new HttpException(
        { error: 'invalid_grant', error_description: 'Code has expired' },
        HttpStatus.BAD_REQUEST
      );
    }

    // Validate redirect_uri if one was stored with the code
    if (auth.redirectUri && options?.redirectUri !== auth.redirectUri) {
      throw new HttpException(
        { error: 'invalid_grant', error_description: 'redirect_uri mismatch' },
        HttpStatus.BAD_REQUEST,
      );
    }

    // Validate the PKCE code_verifier — mandatory: every code is created with
    // an S256 challenge, so a stored row without one is a pre-v1.0.0 leftover
    // and is rejected rather than exchanged.
    if (!auth.codeChallenge || auth.codeChallengeMethod !== 'S256') {
      throw new HttpException(
        { error: 'invalid_grant', error_description: 'Authorization code predates mandatory PKCE — restart the flow' },
        HttpStatus.BAD_REQUEST,
      );
    }
    if (!options?.codeVerifier) {
      throw new HttpException(
        { error: 'invalid_grant', error_description: 'code_verifier required' },
        HttpStatus.BAD_REQUEST,
      );
    }
    const verifierHash = crypto
      .createHash('sha256')
      .update(options.codeVerifier)
      .digest('base64url')
      .replace(/=+$/, '');
    if (verifierHash !== auth.codeChallenge) {
      throw new HttpException(
        { error: 'invalid_grant', error_description: 'code_verifier mismatch' },
        HttpStatus.BAD_REQUEST,
      );
    }

    const token = 'pos_' + makeId(40);
    const encryptedToken = this.lookupHash(token);
    const refreshToken = 'posr_' + makeId(48);
    const encryptedRefreshToken = this.lookupHash(refreshToken);
    const tokenExpiresAt = new Date(Date.now() + 3600 * 1000); // 1 hour
    const refreshTokenExpiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000); // 30 days

    const { count } = await this._oauthRepository.exchangeCodeForToken(
      auth.id,
      auth.organizationId,
      auth.userId,
      encryptedCode,
      encryptedToken,
      {
        refreshToken: encryptedRefreshToken,
        tokenExpiresAt,
        refreshTokenExpiresAt,
        scope: auth.scope || options?.scope,
      },
    );

    // Another request consumed the code after our read: lose the race without
    // returning credentials or touching the winner's persisted token.
    if (count !== 1) {
      throw new HttpException(
        { error: 'invalid_grant' },
        HttpStatus.BAD_REQUEST
      );
    }

    return {
      id: auth.organizationId,
      cus: auth.organization.paymentId,
      access_token: token,
      token_type: 'bearer',
      expires_in: 3600,
      refresh_token: refreshToken,
      scope: auth.scope || options?.scope,
    };
  }

  async refreshAccessToken(refreshToken: string, clientId: string, clientSecret: string) {
    const app = await this._oauthRepository.getAppByClientId(clientId);
    if (!app) {
      throw new HttpException(
        { error: 'invalid_client' },
        HttpStatus.UNAUTHORIZED
      );
    }

    if (!this.matchesStoredSecret(app.clientSecret, clientSecret)) {
      throw new HttpException(
        { error: 'invalid_client' },
        HttpStatus.UNAUTHORIZED
      );
    }

    const encryptedRefresh = this.lookupHash(refreshToken);
    const auth = await this._oauthRepository.findByRefreshToken(encryptedRefresh);
    if (!auth) {
      const previousAuth = await this._oauthRepository.findByPreviousRefreshToken(encryptedRefresh);
      if (previousAuth?.oauthAppId === app.id) {
        await this._oauthRepository.revokeAuthorization(previousAuth.userId, previousAuth.id);
      }
      throw new HttpException(
        { error: 'invalid_grant' },
        HttpStatus.BAD_REQUEST
      );
    }

    if (auth.oauthAppId !== app.id) {
      throw new HttpException(
        { error: 'invalid_grant' },
        HttpStatus.BAD_REQUEST
      );
    }

    // Fail closed on a missing expiry, like findByAccessToken: a row with a
    // refresh token but no refreshTokenExpiresAt must not refresh forever.
    if (
      auth.revokedAt ||
      !auth.refreshTokenExpiresAt ||
      new Date() > auth.refreshTokenExpiresAt
    ) {
      throw new HttpException(
        { error: 'invalid_grant', error_description: 'Refresh token expired or revoked' },
        HttpStatus.BAD_REQUEST
      );
    }

    // Rotate tokens
    const newToken = 'pos_' + makeId(40);
    const encryptedNewToken = this.lookupHash(newToken);
    const newRefreshToken = 'posr_' + makeId(48);
    const encryptedNewRefresh = this.lookupHash(newRefreshToken);
    const tokenExpiresAt = new Date(Date.now() + 3600 * 1000);
    const refreshTokenExpiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000);

    const rotation = await this._oauthRepository.updateTokens(auth.id, auth.organizationId, auth.userId, {
      accessToken: encryptedNewToken,
      refreshToken: encryptedNewRefresh,
      previousRefreshToken: encryptedRefresh,
      tokenExpiresAt,
      refreshTokenExpiresAt,
    });

    if (!rotation.count) {
      throw new HttpException(
        { error: 'invalid_grant' },
        HttpStatus.BAD_REQUEST
      );
    }

    return {
      access_token: newToken,
      token_type: 'bearer',
      expires_in: 3600,
      refresh_token: newRefreshToken,
    };
  }

  async getOrgByOAuthToken(token: string) {
    const encrypted = this.lookupHash(token);
    const authorization = await this._oauthRepository.findByAccessToken(encrypted);
    if (!authorization) {
      return null;
    }

    // The grant is personal to the user + org it was issued for. Token expiry
    // and revocation are not enough: leaving or being removed from the org
    // deletes the membership but not this row, so the access token would
    // otherwise keep authenticating. Fail closed (the middleware maps null to
    // 401) unless an enabled membership for the granting org still exists.
    const membership = authorization.user?.organizations?.find(
      (org) => org.organizationId === authorization.organizationId
    );
    if (!membership || membership.disabled) {
      return null;
    }

    return authorization;
  }

  async getApprovedApps(userId: string) {
    return this._oauthRepository.getApprovedApps(userId);
  }

  async revokeApp(userId: string, authId: string) {
    await this._oauthRepository.revokeAuthorization(userId, authId);
    return { success: true };
  }
}
