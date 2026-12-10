import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sign } from 'jsonwebtoken';
import { EnterpriseController } from './enterprise.controller';

const JWT_SECRET = 'enterprise-controller-session-secret-for-tests';
const PROVISIONING_SECRET = 'enterprise-controller-provisioning-secret-for-tests';

const validClaims = {
  id: 'external-user-1',
  name: 'Enterprise User',
  email: 'person@example.com',
  saasName: 'acme',
};

function makeController() {
  const organizationService = {
    createMaxUser: vi.fn().mockResolvedValue({ id: 'org-1' }),
  };
  const controller = new EnterpriseController(
    {} as any,
    organizationService as any,
    {} as any,
    {} as any,
    {} as any
  );
  return { controller, organizationService };
}

function provisioningToken(
  overrides: Record<string, unknown> = {},
  options: { secret?: string; expiresIn?: number } = {}
) {
  return sign(
    { ...validClaims, purpose: 'enterprise-provision', ...overrides },
    options.secret ?? PROVISIONING_SECRET,
    { algorithm: 'HS256', expiresIn: options.expiresIn ?? 300 }
  );
}

describe('EnterpriseController.createUser', () => {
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

  it.each([
    ['session', {}],
    ['password reset', { purpose: 'password_reset', expires: '20 minutes' }],
    ['activation', { purpose: 'activation', activated: false }],
    ['invite', { purpose: 'invite', orgId: 'org-1', role: 'USER' }],
  ])('rejects a normal %s token and creates nothing', async (_name, claims) => {
    const { controller, organizationService } = makeController();
    const token = sign(
      { ...validClaims, ...claims },
      JWT_SECRET,
      { algorithm: 'HS256', expiresIn: 300 }
    );

    expect(await controller.createUser(token)).toEqual({ success: false });
    expect(organizationService.createMaxUser).not.toHaveBeenCalled();
  });

  it('rejects an enterprise-purpose token signed with the session secret', async () => {
    const { controller, organizationService } = makeController();

    expect(
      await controller.createUser(provisioningToken({}, { secret: JWT_SECRET }))
    ).toEqual({ success: false });
    expect(organizationService.createMaxUser).not.toHaveBeenCalled();
  });

  it('accepts only the dedicated short-lived provisioning credential', async () => {
    const { controller, organizationService } = makeController();

    expect(await controller.createUser(provisioningToken())).toEqual({
      id: 'org-1',
    });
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

    expect(await controller.createUser(provisioningToken(claims))).toEqual({
      success: false,
    });
    expect(organizationService.createMaxUser).not.toHaveBeenCalled();
  });

  it('rejects an expired provisioning token', async () => {
    const { controller, organizationService } = makeController();

    expect(
      await controller.createUser(provisioningToken({}, { expiresIn: -1 }))
    ).toEqual({ success: false });
    expect(organizationService.createMaxUser).not.toHaveBeenCalled();
  });

  it('rejects a provisioning token with a lifetime over five minutes', async () => {
    const { controller, organizationService } = makeController();

    expect(
      await controller.createUser(provisioningToken({}, { expiresIn: 301 }))
    ).toEqual({ success: false });
    expect(organizationService.createMaxUser).not.toHaveBeenCalled();
  });

  it('fails closed when the provisioning secret is not configured', async () => {
    delete process.env.ENTERPRISE_PROVISIONING_SECRET;
    const { controller, organizationService } = makeController();

    expect(await controller.createUser(provisioningToken())).toEqual({
      success: false,
    });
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
        await controller.createUser(provisioningToken({}, { secret }))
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

    expect(await controller.createUser(provisioningToken(claims))).toEqual({
      success: false,
    });
    expect(organizationService.createMaxUser).not.toHaveBeenCalled();
  });
});
