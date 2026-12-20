import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { FederationRepository } from '@postmill-ai/nestjs-libraries/database/prisma/federation/federation.repository';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { isPlaceholderLoginEmail } from '@postmill-ai/nestjs-libraries/database/prisma/users/email-verification';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { sign } from 'jsonwebtoken';
import crypto from 'crypto';

// "Postmill ID" federation: the fixed audience for id_tokens issued to pinned
// first-party clients (the template store). There is no client registration —
// the audience + the FEDERATION_TRUSTED_REDIRECT_URIS allow-list pin the client.
export const FEDERATION_AUDIENCE = 'postmill-template-store';

// Only these scopes may be granted through federation — never mcp:* or any
// client-invented scope. Identity scopes map 1:1 to a claim group in
// buildClaims; `templates:install` is the first CAPABILITY scope — it grants
// no claims, it authorizes POST /federation/install-template.
export const FEDERATION_SCOPES = ['profile', 'email', 'org', 'templates:install'] as const;

// Granted when the client omits `scope` entirely: identity ONLY. Capability
// scopes must be requested explicitly and consented to by name — a store
// client written before templates:install existed must never receive it by
// default.
const FEDERATION_DEFAULT_SCOPES: readonly FederationScope[] = ['profile', 'email', 'org'];

export type FederationScope = (typeof FEDERATION_SCOPES)[number];

// The template store builds this from its own `callbackUrl()` helper, which
// gives every login provider its own path — the convention this instance also
// documents for its inbound providers (docs/operations-guide/oauth-sso.md).
// Matching is exact full-string, so this value and the store's must agree
// character for character or every authorize fails with invalid_request.
const DEFAULT_TRUSTED_REDIRECT_URIS = [
  'https://templates.postmill.ai/auth/callback/postmill',
];

interface IdentityKeys {
  kid: string;
  publicJwk: { kty: string; n: string; e: string };
  privateKeyPem: string;
}

// The instance identity is a singleton row per DEPLOYMENT, not per process. Every
// replica inserts with this fixed key, so concurrent first use collides on the
// unique index (InstanceIdentity.singletonKey) instead of persisting divergent
// keys; the loser then adopts the winner's row. The column default has the same
// value — see migration 20261212091500_instance_identity_singleton.
const FEDERATION_IDENTITY_SINGLETON_KEY = 'instance';

@Injectable()
export class FederationService {
  private _identityCache?: IdentityKeys;

  constructor(
    private _federationRepository: FederationRepository,
    private _encryptionService: EncryptionService,
    private _designService: DesignService,
    private _rolesService: RolesService
  ) {}

  private lookupHash(value: string) {
    return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
  }

  private issuer() {
    const issuer =
      process.env.FEDERATION_ISSUER ||
      process.env.NEXT_PUBLIC_OVERRIDE_BACKEND_URL ||
      process.env.BACKEND_URL ||
      process.env.NEXT_PUBLIC_BACKEND_URL;
    if (!issuer) {
      throw new HttpException(
        {
          error: 'server_error',
          error_description:
            'Federation issuer is not configured (NEXT_PUBLIC_BACKEND_URL, BACKEND_URL, or FEDERATION_ISSUER)',
        },
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
    return issuer.replace(/\/+$/, '');
  }

  private frontendUrl() {
    const frontendUrl = process.env.FRONTEND_URL;
    if (!frontendUrl) {
      throw new HttpException(
        {
          error: 'server_error',
          error_description:
            'FRONTEND_URL is not configured — it is the published authorization_endpoint for federation',
        },
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
    return frontendUrl.replace(/\/+$/, '');
  }

  trustedRedirectUris() {
    const fromEnv = (process.env.FEDERATION_TRUSTED_REDIRECT_URIS || '')
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);
    return fromEnv.length ? fromEnv : DEFAULT_TRUSTED_REDIRECT_URIS;
  }

  private cacheIdentity(identity: {
    kid: string;
    publicJwk: unknown;
    privateKeyEnc: string;
  }): IdentityKeys {
    this._identityCache = {
      kid: identity.kid,
      publicJwk: identity.publicJwk as IdentityKeys['publicJwk'],
      privateKeyPem: this._encryptionService.decrypt(identity.privateKeyEnc),
    };
    return this._identityCache;
  }

  private async getOrCreateIdentity(): Promise<IdentityKeys> {
    if (this._identityCache) {
      return this._identityCache;
    }

    const existing = await this._federationRepository.getIdentity();
    if (existing) {
      return this.cacheIdentity(existing);
    }

    // First boot: generate the instance's RS256 identity with zero operator
    // configuration. The private PEM is encrypted at rest via EncryptionService
    // (AES-256-GCM, v2:) — the same store used for channel secrets.
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const publicJwk = publicKey.export({ format: 'jwk' }) as IdentityKeys['publicJwk'];
    const privateKeyPem = privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string;
    const kid = crypto
      .createHash('sha256')
      .update(publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex')
      .slice(0, 16);

    try {
      // The singleton key (not the random row id) is what makes concurrent first
      // use safe: whichever replica loses the insert hits the unique index and
      // adopts the winner below instead of caching its own key. Relying on the
      // independently generated `kid` never worked — distinct keys never collide.
      await this._federationRepository.createIdentity({
        kid,
        singletonKey: FEDERATION_IDENTITY_SINGLETON_KEY,
        publicJwk,
        privateKeyEnc: this._encryptionService.encrypt(privateKeyPem),
      });
    } catch (err) {
      // The only legitimate failure is losing the unique race with a concurrent
      // boot. Re-read once: if a row now exists, use it. Anything else (DB down,
      // encryption key missing) must surface, not recurse.
      const winner = await this._federationRepository.getIdentity();
      if (!winner) {
        throw err;
      }
      return this.cacheIdentity(winner);
    }

    this._identityCache = { kid, publicJwk, privateKeyPem };
    return this._identityCache;
  }

  async getJwks() {
    const { kid, publicJwk } = await this.getOrCreateIdentity();
    return {
      keys: [
        {
          kty: publicJwk.kty,
          use: 'sig',
          alg: 'RS256',
          kid,
          n: publicJwk.n,
          e: publicJwk.e,
        },
      ],
    };
  }

  async getDiscoveryDocument() {
    const issuer = this.issuer();
    return {
      issuer,
      authorization_endpoint: `${this.frontendUrl()}/oauth/authorize?client=federation`,
      token_endpoint: `${issuer}/federation/token`,
      userinfo_endpoint: `${issuer}/federation/userinfo`,
      jwks_uri: `${issuer}/federation/jwks`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      id_token_signing_alg_values_supported: ['RS256'],
      subject_types_supported: ['public'],
      scopes_supported: [...FEDERATION_SCOPES],
      claims_supported: ['sub', 'name', 'picture', 'email', 'email_verified', 'org'],
      audience: FEDERATION_AUDIENCE,
    };
  }

  validateAuthorizeRequest(redirectUri?: string) {
    if (!redirectUri || !this.trustedRedirectUris().includes(redirectUri)) {
      throw new HttpException(
        {
          error: 'invalid_request',
          error_description: 'redirect_uri is not a trusted federation redirect',
        },
        HttpStatus.BAD_REQUEST
      );
    }
    return { redirectUri };
  }

  private sanitizeScope(scope?: string): FederationScope[] {
    const requested = (scope || FEDERATION_DEFAULT_SCOPES.join(' '))
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const granted = requested.filter((s): s is FederationScope =>
      (FEDERATION_SCOPES as readonly string[]).includes(s)
    );
    if (!granted.length) {
      throw new HttpException(
        {
          error: 'invalid_scope',
          error_description: `scope must contain at least one of: ${FEDERATION_SCOPES.join(', ')}`,
        },
        HttpStatus.BAD_REQUEST
      );
    }
    return [...new Set(granted)];
  }

  /**
   * `templates:install` is a capability that creates designs and bundled media
   * in the granting organization, so it is subordinate to the granting
   * member's CURRENT `media:create`/`media:manage` permission — the same
   * resolution path as `OrgRbacGuard` and the AI Designer gateway. Checked at
   * consent and again on every install, so a role downgrade, a disabled
   * membership, or removal from the org closes existing grants immediately.
   * Platform super-admins bypass org-scoped RBAC (`User.isSuperAdmin`), same
   * as `OrgRbacGuard` and `AiDesignerGateway._authorize`.
   */
  private async assertTemplateInstallPermission(
    organizationId: string,
    userId: string,
    isSuperAdmin: boolean
  ) {
    if (isSuperAdmin) {
      return;
    }
    const effective = await this._rolesService.getEffectivePermissions(
      organizationId,
      userId
    );
    if (
      !effective ||
      (!effective.permissions.includes('media:create') &&
        !effective.permissions.includes('media:manage'))
    ) {
      throw new HttpException(
        {
          error: 'access_denied',
          error_description:
            'Installing templates creates media in this organization and requires the media:create permission',
          message:
            'Your role does not allow creating media in this organization',
        },
        HttpStatus.FORBIDDEN
      );
    }
  }

  async createAuthorizationCode(
    userId: string,
    organizationId: string,
    options: {
      redirectUri: string;
      codeChallenge?: string;
      codeChallengeMethod?: string;
      nonce?: string;
      scope?: string;
      isSuperAdmin?: boolean;
    }
  ) {
    this.validateAuthorizeRequest(options.redirectUri);

    // PKCE is mandatory, same rule as the MCP OAuth flow.
    if (!options.codeChallenge || options.codeChallengeMethod !== 'S256') {
      throw new HttpException(
        {
          error: 'invalid_request',
          error_description:
            'code_challenge with code_challenge_method=S256 is required',
        },
        HttpStatus.BAD_REQUEST
      );
    }

    const scopes = this.sanitizeScope(options.scope);
    if (scopes.includes('templates:install')) {
      await this.assertTemplateInstallPermission(
        organizationId,
        userId,
        options.isSuperAdmin === true
      );
    }
    const scope = scopes.join(' ');
    const code = makeId(32);
    const codeExpiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await this._federationRepository.upsertGrant({
      userId,
      organizationId,
      authorizationCode: this.lookupHash(code),
      codeExpiresAt,
      redirectUri: options.redirectUri,
      codeChallenge: options.codeChallenge,
      codeChallengeMethod: options.codeChallengeMethod || null,
      nonce: options.nonce,
      scope,
    });

    return code;
  }

  private roleKeyFor(grant: {
    organizationId: string;
    user: { organizations: { organizationId: string; roleRef?: { key: string } | null }[] };
  }) {
    return grant.user.organizations.find(
      (m) => m.organizationId === grant.organizationId
    )?.roleRef?.key;
  }

  private buildClaims(
    grant: {
      organizationId: string;
      scope: string | null;
      organization: { id: string; name: string };
      user: {
        id: string;
        email: string;
        emailVerified: boolean;
        organizations: { organizationId: string; roleRef?: { key: string } | null }[];
        profile?: {
          name?: string | null;
          lastName?: string | null;
          avatarUrl?: string | null;
          picture?: { path: string } | null;
        } | null;
      };
    },
    scopes: FederationScope[]
  ) {
    const claims: Record<string, unknown> = { sub: grant.user.id };
    const profile = grant.user.profile;

    if (scopes.includes('profile')) {
      const fullName = [profile?.name, profile?.lastName]
        .filter(Boolean)
        .join(' ')
        .trim();
      claims.name = fullName || grant.user.email.split('@')[0];
      const picture = profile?.avatarUrl || profile?.picture?.path;
      if (picture) {
        claims.picture = picture;
      }
    }

    if (scopes.includes('email')) {
      claims.email = grant.user.email;
      // Verification is an explicit, stored proof — never `activated`, which
      // is true for OAuth sign-ups, auto-activated LOCAL accounts when email
      // delivery is off, and accounts whose address the user typed after a
      // provider withheld one. Placeholder addresses can never be verified.
      claims.email_verified =
        grant.user.emailVerified === true &&
        !isPlaceholderLoginEmail(grant.user.email);
    }

    if (scopes.includes('org')) {
      claims.org = {
        id: grant.organization.id,
        name: grant.organization.name,
        role: this.roleKeyFor(grant),
      };
    }

    return claims;
  }

  /**
   * Mirrors `FederationRepository.hasEnabledMembership`: an activated user with
   * an enabled membership in the grant's own organization. Re-checked here at
   * the token-signing boundary so a disabled/removed member can never receive
   * an id_token, regardless of how the grant was loaded.
   */
  private hasEnabledMembership(grant: {
    organizationId: string;
    user: {
      activated: boolean;
      organizations: Array<{ organizationId: string; disabled: boolean }>;
    };
  }) {
    return (
      grant.user.activated &&
      grant.user.organizations.some(
        (membership) =>
          membership.organizationId === grant.organizationId &&
          !membership.disabled
      )
    );
  }

  async exchangeCode(
    code: string,
    redirectUri: string,
    codeVerifier?: string
  ) {
    const hashedCode = this.lookupHash(code);
    const grant = await this._federationRepository.findByCode(hashedCode);
    // Fail closed on the granting member's status: a code issued before the
    // user was deactivated or their membership disabled/removed must not be
    // exchanged — the id_token below is a sign-in for the store. The
    // repository already filters these out; the explicit check keeps the
    // invariant at the signing boundary and signs nothing.
    if (!grant || !this.hasEnabledMembership(grant)) {
      throw new HttpException(
        { error: 'invalid_grant' },
        HttpStatus.BAD_REQUEST
      );
    }

    if (!grant.codeExpiresAt || new Date() > grant.codeExpiresAt) {
      throw new HttpException(
        { error: 'invalid_grant', error_description: 'Code has expired' },
        HttpStatus.BAD_REQUEST
      );
    }

    if (grant.redirectUri !== redirectUri) {
      throw new HttpException(
        { error: 'invalid_grant', error_description: 'redirect_uri mismatch' },
        HttpStatus.BAD_REQUEST
      );
    }

    // PKCE verification is mandatory — codes are only created with an S256
    // challenge, so a row without one cannot legitimately exist.
    if (!grant.codeChallenge || grant.codeChallengeMethod !== 'S256') {
      throw new HttpException(
        {
          error: 'invalid_grant',
          error_description: 'Authorization code predates mandatory PKCE — restart the flow',
        },
        HttpStatus.BAD_REQUEST
      );
    }
    if (!codeVerifier) {
      throw new HttpException(
        { error: 'invalid_grant', error_description: 'code_verifier required' },
        HttpStatus.BAD_REQUEST
      );
    }
    const verifierHash = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url')
      .replace(/=+$/, '');
    if (verifierHash !== grant.codeChallenge) {
      throw new HttpException(
        { error: 'invalid_grant', error_description: 'code_verifier mismatch' },
        HttpStatus.BAD_REQUEST
      );
    }

    const accessToken = 'posf_' + makeId(40);
    const tokenExpiresAt = new Date(Date.now() + 3600 * 1000); // 1 hour

    const { count } = await this._federationRepository.markCodeExchanged(
      grant.id,
      hashedCode,
      {
        accessToken: this.lookupHash(accessToken),
        tokenExpiresAt,
      }
    );

    // Another request consumed the code after our read: lose the race without
    // returning an access token or overwriting the winner's grant.
    if (count !== 1) {
      throw new HttpException(
        { error: 'invalid_grant' },
        HttpStatus.BAD_REQUEST
      );
    }

    const scopes = this.sanitizeScope(grant.scope || undefined);
    const { kid, privateKeyPem } = await this.getOrCreateIdentity();
    const idToken = sign(
      {
        ...this.buildClaims(grant, scopes),
        ...(grant.nonce ? { nonce: grant.nonce } : {}),
      },
      privateKeyPem,
      {
        algorithm: 'RS256',
        keyid: kid,
        issuer: this.issuer(),
        audience: FEDERATION_AUDIENCE,
        expiresIn: 3600,
      }
    );

    return {
      id_token: idToken,
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: 3600,
      scope: scopes.join(' '),
    };
  }

  async getUserInfo(accessToken: string) {
    const grant = await this._federationRepository.findByAccessToken(
      this.lookupHash(accessToken)
    );
    if (!grant || !this.hasEnabledMembership(grant)) {
      return null;
    }
    return this.buildClaims(grant, this.sanitizeScope(grant.scope || undefined));
  }

  /**
   * The first WRITE capability behind a `posf_` token: install a `.pdesign`
   * template file into the granting org as a new design.
   *
   * The grant's persisted scope string is the authorization record —
   * findByAccessToken already fails closed on expiry/revocation and granting-member
   * status, and the capability check below runs on every call, so an identity-only grant
   * (or one predating the scope) can never install. 401 rejected token,
   * 403 insufficient_scope when the user never consented to it.
   *
   * Consent alone is not sufficient: the granting member's CURRENT role must
   * still carry `media:create`/`media:manage`, so a downgrade after consent
   * (or a disabled/removed membership) revokes the capability for existing
   * tokens as well. 403 access_denied in that case, before any asset lands.
   */
  async installTemplate(
    accessToken: string,
    file: { buffer?: Buffer; path?: string; originalname?: string; size?: number }
  ) {
    const grant = await this._federationRepository.findByAccessToken(
      this.lookupHash(accessToken)
    );
    if (!grant || !this.hasEnabledMembership(grant)) {
      throw new HttpException({ error: 'invalid_token' }, HttpStatus.UNAUTHORIZED);
    }

    // Read the STORED scope tokens directly — not sanitizeScope, whose
    // omitted-scope default exists for the authorize step, not for
    // authorization checks.
    const granted = (grant.scope || '').split(/[\s,]+/).filter(Boolean);
    if (!granted.includes('templates:install')) {
      throw new HttpException(
        {
          error: 'insufficient_scope',
          error_description:
            "This access token was not granted the 'templates:install' scope — repeat the authorization flow and approve template installation",
        },
        HttpStatus.FORBIDDEN
      );
    }

    await this.assertTemplateInstallPermission(
      grant.organizationId,
      grant.userId,
      grant.user?.isSuperAdmin === true
    );

    const design = await this._designService.importDesign(
      grant.organizationId,
      grant.userId,
      file
    );
    return {
      designId: design.id,
      openUrl: `${this.frontendUrl()}/media/designer?designId=${design.id}`,
    };
  }

  async getGrantsForUser(userId: string) {
    const grants = await this._federationRepository.getGrantsForUser(userId);
    return grants.map((grant) => ({
      id: grant.id,
      client: {
        name: 'Postmill Template Store',
        audience: FEDERATION_AUDIENCE,
      },
      organization: grant.organization,
      scope: grant.scope,
      createdAt: grant.createdAt,
    }));
  }

  async revoke(userId: string, grantId: string) {
    const revoked = await this._federationRepository.revoke(userId, grantId);
    if (!revoked) {
      throw new HttpException(
        { error: 'not_found', error_description: 'No active grant with that id' },
        HttpStatus.NOT_FOUND
      );
    }
    return { success: true };
  }
}
