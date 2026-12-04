import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { TemplateStoreController } from './template-store.controller';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const permission = (target: object, method: string) =>
  Reflect.getMetadata(REQUIRE_PERMISSION_KEY, (target as Record<string, object>)[method]);

describe('TemplateStoreController', () => {
  it('is registered for session auth and CSRF', () => {
    const moduleSource = readFileSync(resolve(process.cwd(), 'apps/backend/src/api/api.module.ts'), 'utf8');
    const authenticatedBlock = moduleSource.split('export const authenticatedController = [')[1].split('];')[0];
    expect(authenticatedBlock).toContain('TemplateStoreController');
  });

  it.each([
    ['status', { resource: 'media', action: 'read' }],
    ['start', { resource: 'organization', action: 'update' }],
    ['complete', { resource: 'organization', action: 'update' }],
    ['disconnect', { resource: 'organization', action: 'update' }],
  ])('%s has the intended RBAC gate', (method, expected) => {
    expect(permission(TemplateStoreController.prototype, method)).toEqual(expected);
  });

  it('keeps handlers thin and forwards org, user, and validated input', async () => {
    const service = {
      status: vi.fn(async () => ({ pairing: null })),
      start: vi.fn(async () => ({ url: 'https://store.example/authorize' })),
      complete: vi.fn(async () => ({ paired: true })),
      disconnect: vi.fn(async () => ({ disconnected: true })),
    };
    const controller = new TemplateStoreController(service as any, {} as any, {} as any);
    const org = { id: 'org-1', name: 'Acme' } as any;
    const user = { id: 'user-1' } as any;

    await controller.status(org);
    await controller.start(org, user, { returnTo: '/media/designer?designId=one' });
    await controller.complete(org, user, { state: 'state', code: 'code' });
    await controller.disconnect(org);

    expect(service.status).toHaveBeenCalledWith(org);
    expect(service.start).toHaveBeenCalledWith(org, user, '/media/designer?designId=one');
    expect(service.complete).toHaveBeenCalledWith(org, user, { state: 'state', code: 'code' });
    expect(service.disconnect).toHaveBeenCalledWith(org);
  });
});
