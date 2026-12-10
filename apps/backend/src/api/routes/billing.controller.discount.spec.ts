import 'reflect-metadata';
import { Controller, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BillingController } from './billing.controller';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';

const payments = {
  applyDiscount: vi.fn(),
};

@Controller('/billing')
class TestBillingController extends BillingController {
  constructor() {
    super(
      { getSubscriptionByOrganizationId: vi.fn() } as any,
      payments as any,
      {} as any
    );
  }
}

describe('POST /billing/apply-discount', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const testingModule = await Test.createTestingModule({
      controllers: [TestBillingController],
      providers: [],
    })
      .overrideGuard(OrgRbacGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = testingModule.createNestApplication();
    app.use((req, _res, next) => {
      req.org = { id: 'org-1', name: 'Org' };
      next();
    });
    app.useGlobalPipes(new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }));
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => app.close());

  it('keeps 201 when the discount was applied', async () => {
    payments.applyDiscount.mockResolvedValue(true);

    const response = await fetch(`${baseUrl}/billing/apply-discount`, { method: 'POST' });

    expect(response.status).toBe(201);
    expect(payments.applyDiscount).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'org-1' })
    );
  });

  it('returns a failure status with a reason when the discount was not applied', async () => {
    payments.applyDiscount.mockResolvedValue(false);

    const response = await fetch(`${baseUrl}/billing/apply-discount`, { method: 'POST' });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      message: 'Discount is not available for this subscription',
    });
  });
});
