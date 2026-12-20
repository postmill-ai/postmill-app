import 'reflect-metadata';
import { Controller, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NextFunction, Request, Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BillingController } from './billing.controller';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';
import { SuperAdminGuard } from '@postmill-ai/backend/services/auth/rbac/super-admin.guard';

const GUARDS_METADATA = '__guards__';

const org = { id: 'org-1', name: 'Org' } as any;
const owner = { id: 'user-1', email: 'owner@example.com', isSuperAdmin: false } as any;
const superAdmin = { id: 'admin-1', email: 'admin@example.com', isSuperAdmin: true } as any;

const subscriptionService = {
  getSubscriptionByOrganizationId: vi.fn(),
  addSubscription: vi.fn().mockResolvedValue(undefined),
};

const payments = {
  refundCharges: vi.fn().mockResolvedValue({ ok: true }),
  grantSubscription: vi.fn().mockResolvedValue(undefined),
};

const cancellation = {};

@Controller('/billing')
class TestBillingController extends BillingController {
  constructor() {
    super(subscriptionService as any, payments as any, cancellation as any);
  }
}

describe('BillingController — operator-only plan grants and refunds', () => {
  let app: INestApplication;
  let baseUrl: string;

  const post = (path: string, body: unknown, superAdminCaller = false) =>
    fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(superAdminCaller ? { 'x-super-admin': 'true' } : {}),
      },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    const testingModule = await Test.createTestingModule({
      controllers: [TestBillingController],
      providers: [],
    })
      // RBAC is orthogonal here: an org owner passes billing:manage. The
      // SuperAdminGuard under test is the gate that must reject them.
      .overrideGuard(OrgRbacGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = testingModule.createNestApplication();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as any).org = org;
      (req as any).user =
        req.headers['x-super-admin'] === 'true' ? superAdmin : owner;
      next();
    });
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      })
    );
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => app.close());

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('POST /billing/add-subscription', () => {
    it('rejects an org owner who is not a super-admin with 403', async () => {
      const response = await post('/billing/add-subscription', {
        subscription: 'AGENCY',
      });

      expect(response.status).toBe(403);
      expect(payments.grantSubscription).not.toHaveBeenCalled();
    });

    it('lets a super-admin grant a plan', async () => {
      const response = await post(
        '/billing/add-subscription',
        { subscription: 'AGENCY' },
        true
      );

      expect(response.status).toBe(201);
      expect(payments.grantSubscription).toHaveBeenCalledWith(
        org.id,
        superAdmin.id,
        'AGENCY'
      );
    });
  });

  describe('POST /billing/refund-charges', () => {
    it('rejects an org owner who is not a super-admin with 403', async () => {
      const response = await post('/billing/refund-charges', {
        chargeIds: ['ch_1'],
      });

      expect(response.status).toBe(403);
      expect(payments.refundCharges).not.toHaveBeenCalled();
    });

    it('lets a super-admin refund charges', async () => {
      const response = await post(
        '/billing/refund-charges',
        { chargeIds: ['ch_1'] },
        true
      );

      expect(response.status).toBe(201);
      expect(payments.refundCharges).toHaveBeenCalledWith(org.id, ['ch_1'], true);
    });

    it('lets a super-admin keep the subscription active with cancelSubscription=false', async () => {
      const response = await post(
        '/billing/refund-charges',
        { chargeIds: ['ch_1'], cancelSubscription: false },
        true
      );

      expect(response.status).toBe(201);
      expect(payments.refundCharges).toHaveBeenCalledWith(org.id, ['ch_1'], false);
    });
  });
});

describe('BillingController — in-handler super-admin backstop', () => {
  const controller = new BillingController(
    subscriptionService as any,
    payments as any,
    cancellation as any
  );

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses plan grants when the guard is bypassed', async () => {
    await expect(
      controller.addSubscription({ subscription: 'AGENCY' } as any, owner, org)
    ).rejects.toMatchObject({ status: 403 });
    expect(payments.grantSubscription).not.toHaveBeenCalled();
  });

  it('refuses refunds when the guard is bypassed', async () => {
    await expect(
      controller.refundCharges(owner, org, { chargeIds: ['ch_1'] } as any)
    ).rejects.toMatchObject({ status: 403 });
    expect(payments.refundCharges).not.toHaveBeenCalled();
  });

  it('still delegates for super-admins', async () => {
    await controller.addSubscription(
      { subscription: 'PRO' } as any,
      superAdmin,
      org
    );
    await controller.refundCharges(superAdmin, org, {
      chargeIds: ['ch_2'],
    } as any);

    expect(payments.grantSubscription).toHaveBeenCalledWith(
      org.id,
      superAdmin.id,
      'PRO'
    );
    expect(payments.refundCharges).toHaveBeenCalledWith(org.id, ['ch_2'], true);
  });
});

// The in-handler backstop throws the same 403 as SuperAdminGuard, so the HTTP
// assertions above cannot prove the structural guard is still attached. Pin the
// guard metadata directly — removing it must fail this test.
describe('BillingController — structural super-admin gate', () => {
  it.each(['addSubscription', 'refundCharges'] as const)(
    '%s carries SuperAdminGuard',
    (method) => {
      const guards =
        Reflect.getMetadata(
          GUARDS_METADATA,
          BillingController.prototype[method]
        ) ?? [];

      expect(guards).toContain(SuperAdminGuard);
    }
  );
});
