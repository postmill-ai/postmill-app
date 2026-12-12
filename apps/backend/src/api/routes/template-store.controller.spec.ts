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
    ['preflight', { resource: 'media', action: 'read' }],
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
    const controller = new TemplateStoreController(service as any, {} as any, {} as any, {} as any);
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


describe('TemplateStoreController preflight and creation checks', () => {
  it('builds preflight from existing Inngest health and the shared allowance snapshot', async () => {
    const submissions = {
      preflight: vi.fn(async (_org, _designId, readiness, allowance) => ({
        ...readiness,
        videoExports: { required: 2, available: await allowance() },
      })),
    };
    const permissions = {
      getVideoExportAllowance: vi.fn(async () => ({ used: 12, inFlight: 1, available: 2 })),
      check: vi.fn(),
    };
    const health = {
      getHealth: vi.fn(async () => ({ inngest: { useInngest: true, healthy: true, eventApiReachable: true } })),
    };
    const controller = new TemplateStoreController({} as any, submissions as any, permissions as any, health as any);
    const org = { id: 'org-1', createdAt: new Date() } as any;

    await expect(controller.preflight(org, 'design-1')).resolves.toEqual({
      jobReady: true,
      videoExports: { required: 2, available: 2 },
    });
    expect(health.getHealth).toHaveBeenCalledOnce();
    expect(permissions.getVideoExportAllowance).toHaveBeenCalledWith('org-1', org.createdAt);
    expect(permissions.check).not.toHaveBeenCalled();
  });

  it('passes repeatable job and whole-batch allowance guards into creation', async () => {
    const submissions = { create: vi.fn() };
    const permissions = {
      getVideoExportAllowance: vi.fn(async () => ({ used: 14, inFlight: 0, available: 1 })),
    };
    const health = {
      getHealth: vi.fn(async () => ({ inngest: { useInngest: true, healthy: true, eventApiReachable: true } })),
    };
    const controller = new TemplateStoreController({} as any, submissions as any, permissions as any, health as any);
    const org = { id: 'org-1', createdAt: new Date() } as any;
    const body = { designId: 'design-1' } as any;

    controller.submitVideo(org, { id: 'user-1' } as any, body);
    const videoArgs = submissions.create.mock.calls[0];
    await expect(videoArgs[4](2)).rejects.toThrow('Video-export allowance exhausted');
    await expect(videoArgs[4](1)).resolves.toBeUndefined();
    await expect(videoArgs[5]()).resolves.toBeUndefined();

    health.getHealth.mockResolvedValue({ inngest: { useInngest: false, healthy: true, eventApiReachable: true } } as any);
    controller.submitImage(org, { id: 'user-1' } as any, body);
    const imageArgs = submissions.create.mock.calls[1];
    await expect(imageArgs[5]()).rejects.toThrow('Selling requires Inngest');
  });

  it('returns the preflight rights facts from the submission service untouched', async () => {
    const rights = { stock: true, customFonts: true, fontFamilies: ['Custom Sans'], externalHosts: [] };
    const submissions = {
      preflight: vi.fn(async () => ({ jobReady: true, rights })),
    };
    const health = {
      getHealth: vi.fn(async () => ({ inngest: { useInngest: true, healthy: true, eventApiReachable: true } })),
    };
    const controller = new TemplateStoreController({} as any, submissions as any, {} as any, health as any);
    const org = { id: 'org-1', createdAt: new Date() } as any;

    await expect(controller.preflight(org, 'design-1')).resolves.toEqual({ jobReady: true, rights });
    expect(submissions.preflight).toHaveBeenCalledWith(org, 'design-1', { jobReady: true }, expect.any(Function));
  });

  it('blocks preflight and creation when the required submission handler is missing', async () => {
    const submissions = {
      preflight: vi.fn(async (_org, _designId, readiness) => readiness),
      create: vi.fn(),
    };
    const health = {
      getHealth: vi.fn(async () => ({
        inngest: {
          useInngest: true,
          healthy: false,
          missingRequiredFunctions: ['template-store-submission'],
        },
      })),
    };
    const controller = new TemplateStoreController({} as any, submissions as any, {} as any, health as any);
    const org = { id: 'org-1', createdAt: new Date() } as any;

    await expect(controller.preflight(org, 'design-1')).resolves.toEqual({
      jobReady: false,
      jobError: 'Inngest is not ready',
    });
    controller.submitImage(org, { id: 'user-1' } as any, { designId: 'design-1' } as any);
    const createArgs = submissions.create.mock.calls[0];
    await expect(createArgs[5]()).rejects.toThrow('Inngest is not ready');
  });

  it('accepts preflight and creation when the engine is healthy but the event API is unreachable', async () => {
    const submissions = {
      preflight: vi.fn(async (_org, _designId, readiness) => readiness),
      create: vi.fn(),
    };
    const health = {
      getHealth: vi.fn(async () => ({
        inngest: { useInngest: true, healthy: true, eventApiReachable: false, devMode: false },
      })),
    };
    const controller = new TemplateStoreController({} as any, submissions as any, {} as any, health as any);
    const org = { id: 'org-1', createdAt: new Date() } as any;

    await expect(controller.preflight(org, 'design-1')).resolves.toEqual({ jobReady: true });
    controller.submitImage(org, { id: 'user-1' } as any, { designId: 'design-1' } as any);
    const createArgs = submissions.create.mock.calls[0];
    await expect(createArgs[5]()).resolves.toBeUndefined();
  });
});
