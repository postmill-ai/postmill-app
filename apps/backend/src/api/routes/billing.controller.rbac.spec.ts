import 'reflect-metadata';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { BillingController } from './billing.controller';

const prototype = BillingController.prototype;
const mutatingMethods = Object.getOwnPropertyNames(prototype).filter((method) => {
  if (method === 'constructor') return false;
  const httpMethod = Reflect.getMetadata(METHOD_METADATA, prototype[method]);
  return httpMethod === RequestMethod.POST || httpMethod === RequestMethod.DELETE;
});

function permissionFor(method: string) {
  return Reflect.getMetadata(REQUIRE_PERMISSION_KEY, prototype[method]);
}

describe('BillingController RBAC metadata', () => {
  it('discovers the billing mutations', () => {
    expect(mutatingMethods).toEqual(expect.arrayContaining([
      'applyDiscount',
      'finishTrial',
      'embedded',
      'subscribe',
      'prorate',
    ]));
  });

  it.each(mutatingMethods)('%s requires billing:manage', (method) => {
    expect(permissionFor(method)).toEqual({ resource: 'billing', action: 'manage' });
  });

  it.each([
    'getConfig',
    'checkId',
    'checkDiscount',
    'isTrialFinished',
    'getCurrentBilling',
  ])('%s requires billing:read', (method) => {
    expect(permissionFor(method)).toEqual({ resource: 'billing', action: 'read' });
  });

  it.each(['getCharges', 'modifyPayment'])(
    '%s stays restricted to billing:manage',
    (method) => {
      expect(permissionFor(method)).toEqual({ resource: 'billing', action: 'manage' });
    }
  );
});
