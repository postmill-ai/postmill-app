import 'reflect-metadata';
import { Controller, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BillingController } from './billing.controller';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';

const cancellation = {
  cancel: vi.fn().mockImplementation(async () => ({ cancel_at: '2031-01-01T00:00:00Z' })),
  resume: vi.fn().mockImplementation(async () => ({ cancel_at: null })),
  submitFeedback: vi.fn().mockImplementation(async () => ({ stored: true })),
};

@Controller('/billing')
class TestBillingController extends BillingController {
  constructor() {
    super(
      { getSubscriptionByOrganizationId: vi.fn() } as any,
      {} as any,
      cancellation as any
    );
  }
}

describe('Billing cancellation HTTP routes', () => {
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
      req.user = { id: 'user-1', email: 'owner@example.com' };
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

  afterAll(async () => app.close());

  it('serves explicit cancel, resume and feedback-only requests with validated DTOs', async () => {
    const cancelled = await fetch(`${baseUrl}/billing/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'not_using', feedback: 'short' }),
    });
    expect(cancelled.status).toBe(201);
    expect(await cancelled.json()).toEqual({ cancel_at: '2031-01-01T00:00:00Z' });
    expect(cancellation.cancel).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'org-1' }),
      expect.objectContaining({ id: 'user-1' }),
      expect.objectContaining({ reason: 'not_using', feedback: 'short' })
    );

    const resumed = await fetch(`${baseUrl}/billing/resume`, { method: 'POST' });
    expect(resumed.status).toBe(201);
    expect(cancellation.resume).toHaveBeenCalledWith('org-1');

    const feedback = await fetch(`${baseUrl}/billing/cancellation-feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'other', feedback: 'Portal cancellation' }),
    });
    expect(feedback.status).toBe(201);
    expect(cancellation.submitFeedback).toHaveBeenCalledWith(
      'org-1', 'user-1', expect.objectContaining({ reason: 'other' })
    );

  });
});
