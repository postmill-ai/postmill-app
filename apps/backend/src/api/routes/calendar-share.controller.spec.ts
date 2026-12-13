import 'reflect-metadata';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HEADERS_METADATA } from '@nestjs/common/constants';
import { readFileSync } from 'node:fs';
import { CalendarShareController } from './calendar-share.controller';
import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';

describe('CalendarShareController', () => {
  let service: Record<string, ReturnType<typeof vi.fn>>;
  let controller: CalendarShareController;

  beforeEach(() => {
    service = { getShare: vi.fn(), saveShare: vi.fn(), disableShare: vi.fn() };
    controller = new CalendarShareController(service as any);
  });

  it.each(['getShare', 'saveShare', 'disableShare'] as const)(
    'requires posts:update, Pro+ campaign entitlement, and no-store for %s',
    (method) => {
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, CalendarShareController.prototype[method]))
        .toEqual({ resource: 'posts', action: 'update' });
      expect(Reflect.getMetadata(CHECK_POLICIES_KEY, CalendarShareController.prototype[method]))
        .toEqual([[AuthorizationActions.Update, Sections.CAMPAIGNS]]);
      expect(Reflect.getMetadata(HEADERS_METADATA, CalendarShareController.prototype[method]))
        .toEqual([{ name: 'Cache-Control', value: 'private, no-store' }]);
    },
  );

  it('is registered for session auth and CSRF', () => {
    const moduleSource = readFileSync(new URL('../api.module.ts', import.meta.url), 'utf8');
    expect(moduleSource).toMatch(/export const authenticatedController = \[[\s\S]*CalendarShareController,[\s\S]*\];/);
  });

  it('delegates management with organization scope', async () => {
    const target = { scope: 'ALL' as const };
    await controller.getShare({ id: 'org-1' } as any, target);
    await controller.saveShare({ id: 'org-1' } as any, { ...target, enabled: true });
    await controller.disableShare({ id: 'org-1' } as any, target);
    expect(service.getShare).toHaveBeenCalledWith('org-1', target);
    expect(service.saveShare).toHaveBeenCalledWith('org-1', { ...target, enabled: true });
    expect(service.disableShare).toHaveBeenCalledWith('org-1', target);
  });
});
