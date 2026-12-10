import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sign } from 'jsonwebtoken';
import { EnterpriseController } from './enterprise.controller';

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { set: vi.fn() },
}));

vi.mock('@postmill-ai/nestjs-libraries/security/return-url.validator', () => ({
  isAllowedReturnUrl: vi.fn(() => true),
}));

const JWT_SECRET = 'enterprise-controller-session-secret-for-tests';
const PROVISIONING_SECRET = 'enterprise-controller-provisioning-secret-for-tests';

const validClaims = {
  id: 'external-user-1',
  name: 'Enterprise User',
  email: 'person@example.com',
  saasName: 'acme',
};

const urlClaims = {
  redirectUrl: 'https://partner.example/callback',
  apiKey: 'pm_live_enterprise_key',
  provider: 'x',
  webhookUrl: 'https://partner.example/webhook',
  refreshId: 'refresh-1',
};

const deleteClaims = {
  apiKey: 'pm_live_enterprise_key',
  id: 'channel-1',
};

function makeController() {
  const organizationService = {
    createMaxUser: vi.fn().mockResolvedValue({ id: 'org-1' }),
  };
  const apiKeysService = {
    findActiveByHash: vi
      .fn()
      .mockResolvedValue({ organization: { id: 'org-1' } }),
  };
  const integrationService = {
    getPostsForChannel: vi.fn().mockResolvedValue([]),
    deleteChannel: vi.fn().mockResolvedValue(undefined),
  };
  const postsService = {
    deletePost: vi.fn().mockResolvedValue(undefined),
  };
  const integrationManager = {
    getAllowedSocialsIntegrations: vi.fn().mockReturnValue(['x']),
    getSocialIntegration: vi.fn().mockResolvedValue({
      generateAuthUrl: vi.fn().mockResolvedValue({
        codeVerifier: 'verifier',
        state: 'state',
        url: 'https://provider.example/oauth',
      }),
    }),
    requireClientInformation: vi.fn().mockResolvedValue({}),
  };
  const controller = new EnterpriseController(
    integrationManager as any,
    organizationService as any,
    apiKeysService as any,
    integrationService as any,
    postsService as any
  );
  return {
    controller,
    organizationService,
    apiKeysService,
    integrationService,
    postsService,
    integrationManager,
  };
}

function provisioningToken(
  overrides: Record<string, unknown> = {},
  options: { secret?: string; expiresIn?: number } = {}
) {
  return sign(
    { purpose: 'enterprise-provision', ...overrides },
    options.secret ?? PROVISIONING_SECRET,
    { algorithm: 'HS256', expiresIn: options.expiresIn ?? 300 }
  );
}

describe('EnterpriseController', () => {
  const originalJwtSecret = process.env.JWT_SECRET;
  const originalProvisioningSecret =
    process.env.ENTERPRISE_PROVISIONING_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = JWT_SECRET;
    process.env.ENTERPRISE_PROVISIONING_SECRET = PROVISIONING_SECRET;
  });

  afterEach(() => {
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
    if (originalProvisioningSecret === undefined) {
      delete process.env.ENTERPRISE_PROVISIONING_SECRET;
    } else {
      process.env.ENTERPRISE_PROVISIONING_SECRET = originalProvisioningSecret;
    }
  });

  describe('createUser', () => {
    it.each([
      ['session', {}],
      ['password reset', { purpose: 'password_reset', expires: '20 minutes' }],
      ['activation', { purpose: 'activation', activated: false }],
      ['invite', { purpose: 'invite', orgId: 'org-1', role: 'USER' }],
    ])(
      'rejects a normal %s token and creates nothing',
      async (_name, claims) => {
        const { controller, organizationService } = makeController();
        const token = sign(
          { ...validClaims, ...claims },
          JWT_SECRET,
          { algorithm: 'HS256', expiresIn: 300 }
        );

        expect(await controller.createUser(token)).toEqual({ success: false });
        expect(organizationService.createMaxUser).not.toHaveBeenCalled();
      }
    );

    it('rejects an enterprise-purpose token signed with the session secret', async () => {
      const { controller, organizationService } = makeController();

      expect(
        await controller.createUser(
          provisioningToken(validClaims, { secret: JWT_SECRET })
        )
      ).toEqual({ success: false });
      expect(organizationService.createMaxUser).not.toHaveBeenCalled();
    });

    it('accepts only the dedicated short-lived provisioning credential', async () => {
      const { controller, organizationService } = makeController();

      expect(
        await controller.createUser(provisioningToken(validClaims))
      ).toEqual({ id: 'org-1' });
      expect(organizationService.createMaxUser).toHaveBeenCalledWith(
        validClaims.id,
        validClaims.name,
        validClaims.saasName,
        validClaims.email
      );
    });

    it.each([
      ['missing purpose', { purpose: undefined }],
      ['wrong purpose', { purpose: 'password_reset' }],
    ])('rejects a provisioning token with a %s', async (_name, claims) => {
      const { controller, organizationService } = makeController();

      expect(
        await controller.createUser(
          provisioningToken({ ...validClaims, ...claims })
        )
      ).toEqual({ success: false });
      expect(organizationService.createMaxUser).not.toHaveBeenCalled();
    });

    it('rejects an expired provisioning token', async () => {
      const { controller, organizationService } = makeController();

      expect(
        await controller.createUser(
          provisioningToken(validClaims, { expiresIn: -1 })
        )
      ).toEqual({ success: false });
      expect(organizationService.createMaxUser).not.toHaveBeenCalled();
    });

    it('rejects a provisioning token with a lifetime over five minutes', async () => {
      const { controller, organizationService } = makeController();

      expect(
        await controller.createUser(
          provisioningToken(validClaims, { expiresIn: 301 })
        )
      ).toEqual({ success: false });
      expect(organizationService.createMaxUser).not.toHaveBeenCalled();
    });

    it('fails closed when the provisioning secret is not configured', async () => {
      delete process.env.ENTERPRISE_PROVISIONING_SECRET;
      const { controller, organizationService } = makeController();

      expect(
        await controller.createUser(provisioningToken(validClaims))
      ).toEqual({ success: false });
      expect(organizationService.createMaxUser).not.toHaveBeenCalled();
    });

    it('rejects a provisioning token without an expiry', async () => {
      const { controller, organizationService } = makeController();
      const token = sign(
        { ...validClaims, purpose: 'enterprise-provision' },
        PROVISIONING_SECRET,
        { algorithm: 'HS256' }
      );

      expect(await controller.createUser(token)).toEqual({ success: false });
      expect(organizationService.createMaxUser).not.toHaveBeenCalled();
    });

    it.each(['short-secret', JWT_SECRET])(
      'fails closed with an invalid provisioning secret configuration',
      async (secret) => {
        process.env.ENTERPRISE_PROVISIONING_SECRET = secret;
        const { controller, organizationService } = makeController();

        expect(
          await controller.createUser(
            provisioningToken(validClaims, { secret })
          )
        ).toEqual({ success: false });
        expect(organizationService.createMaxUser).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['missing email', { email: undefined }],
      ['invalid email', { email: 'not-an-email' }],
      ['missing saasName', { saasName: undefined }],
      ['literal undefined saasName', { saasName: 'undefined' }],
      ['empty saasName', { saasName: '' }],
      ['whitespace saasName', { saasName: 'bad name' }],
      ['email-unsafe saasName', { saasName: 'bad@name' }],
      ['missing id', { id: undefined }],
    ])('rejects %s without creating anything', async (_name, claims) => {
      const { controller, organizationService } = makeController();

      expect(
        await controller.createUser(
          provisioningToken({ ...validClaims, ...claims })
        )
      ).toEqual({ success: false });
      expect(organizationService.createMaxUser).not.toHaveBeenCalled();
    });
  });

  describe('redirectParams', () => {
    it('rejects a JWT_SECRET-signed token', async () => {
      const { controller, apiKeysService, integrationManager } =
        makeController();
      const token = sign(
        { ...urlClaims, purpose: 'enterprise-provision' },
        JWT_SECRET,
        { algorithm: 'HS256', expiresIn: 300 }
      );

      expect(await controller.redirectParams(token)).toBeUndefined();
      expect(apiKeysService.findActiveByHash).not.toHaveBeenCalled();
      expect(integrationManager.getSocialIntegration).not.toHaveBeenCalled();
    });

    it('accepts a dedicated short-lived provisioning token', async () => {
      const { controller, apiKeysService, integrationManager } =
        makeController();

      expect(
        await controller.redirectParams(provisioningToken(urlClaims))
      ).toBe('https://provider.example/oauth');
      expect(apiKeysService.findActiveByHash).toHaveBeenCalledTimes(1);
      expect(integrationManager.getSocialIntegration).toHaveBeenCalledWith('x');
    });

    it('fails closed when the provisioning secret is not configured', async () => {
      delete process.env.ENTERPRISE_PROVISIONING_SECRET;
      const { controller, apiKeysService } = makeController();

      expect(
        await controller.redirectParams(provisioningToken(urlClaims))
      ).toBeUndefined();
      expect(apiKeysService.findActiveByHash).not.toHaveBeenCalled();
    });
  });

  describe('deleteChannel', () => {
    it('rejects a JWT_SECRET-signed token and deletes nothing', async () => {
      const { controller, integrationService, postsService } = makeController();
      const token = sign(
        { ...deleteClaims, purpose: 'enterprise-provision' },
        JWT_SECRET,
        { algorithm: 'HS256', expiresIn: 300 }
      );

      expect(await controller.deleteChannel(token)).toEqual({ success: false });
      expect(integrationService.getPostsForChannel).not.toHaveBeenCalled();
      expect(integrationService.deleteChannel).not.toHaveBeenCalled();
      expect(postsService.deletePost).not.toHaveBeenCalled();
    });

    it('accepts a dedicated short-lived provisioning token', async () => {
      const { controller, integrationService } = makeController();

      expect(
        await controller.deleteChannel(provisioningToken(deleteClaims))
      ).toEqual({ success: true });
      expect(integrationService.getPostsForChannel).toHaveBeenCalledWith(
        'org-1',
        'channel-1'
      );
      expect(integrationService.deleteChannel).toHaveBeenCalledWith(
        'org-1',
        'channel-1'
      );
    });

    it('fails closed when the provisioning secret is not configured', async () => {
      delete process.env.ENTERPRISE_PROVISIONING_SECRET;
      const { controller, integrationService } = makeController();

      expect(
        await controller.deleteChannel(provisioningToken(deleteClaims))
      ).toEqual({ success: false });
      expect(integrationService.getPostsForChannel).not.toHaveBeenCalled();
      expect(integrationService.deleteChannel).not.toHaveBeenCalled();
    });
  });
});
