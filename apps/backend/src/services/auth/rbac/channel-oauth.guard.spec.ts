import { describe, expect, it, vi, beforeEach } from 'vitest';
import { BadRequestException, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ChannelOAuthGuard } from './channel-oauth.guard';

const context = (request: Record<string, unknown>): ExecutionContext =>
  ({
    switchToHttp: () => ({ getRequest: () => request }),
  }) as ExecutionContext;

describe('ChannelOAuthGuard', () => {
  let rolesService: { getEffectivePermissions: ReturnType<typeof vi.fn> };
  let integrationService: {
    getIntegrationById: ReturnType<typeof vi.fn>;
    existsByInternalId: ReturnType<typeof vi.fn>;
  };
  let guard: ChannelOAuthGuard;

  beforeEach(() => {
    rolesService = { getEffectivePermissions: vi.fn() };
    integrationService = {
      getIntegrationById: vi.fn(),
      existsByInternalId: vi.fn().mockResolvedValue(null),
    };
    guard = new ChannelOAuthGuard(
      rolesService as never,
      integrationService as never,
    );
  });

  it('rejects a viewer starting a new connection', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'viewer',
      permissions: ['channels:read'],
    });

    await expect(
      guard.canActivate(
        context({ user: { id: 'u1' }, org: { id: 'o1' }, query: {} }),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(integrationService.getIntegrationById).not.toHaveBeenCalled();
  });

  it('allows channels:create to start a new connection', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'editor',
      permissions: ['channels:create'],
    });

    await expect(
      guard.canActivate(
        context({ user: { id: 'u1' }, org: { id: 'o1' }, query: {} }),
      ),
    ).resolves.toBe(true);
    expect(rolesService.getEffectivePermissions).toHaveBeenCalledWith('o1', 'u1');
  });

  it('requires channels:update rather than channels:create for reconnects', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'custom',
      permissions: ['channels:create'],
    });

    await expect(
      guard.canActivate(
        context({
          user: { id: 'u1' },
          org: { id: 'o1' },
          query: { refresh: 'channel-1' },
        }),
      ),
    ).rejects.toThrow('Insufficient permissions');
    expect(integrationService.getIntegrationById).not.toHaveBeenCalled();
  });

  it.each(['channels:update', 'channels:manage'])(
    'allows %s to reconnect an owned channel',
    async (permission) => {
      rolesService.getEffectivePermissions.mockResolvedValue({
        role: 'editor',
        permissions: [permission],
      });
      integrationService.getIntegrationById.mockResolvedValue({ id: 'channel-1' });

      await expect(
        guard.canActivate(
          context({
            user: { id: 'u1' },
            org: { id: 'o1' },
            query: { refresh: 'channel-1' },
          }),
        ),
      ).resolves.toBe(true);
      expect(integrationService.getIntegrationById).toHaveBeenCalledWith('o1', 'channel-1');
    },
  );

  it('allows reconnecting an owned channel by provider internal ID', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'editor',
      permissions: ['channels:update'],
    });
    integrationService.getIntegrationById.mockResolvedValue(null);
    integrationService.existsByInternalId.mockResolvedValue({ id: 'channel-1' });

    await expect(
      guard.canActivate(
        context({
          user: { id: 'u1' },
          org: { id: 'o1' },
          query: { refresh: 'provider-account-1' },
        }),
      ),
    ).resolves.toBe(true);
    expect(integrationService.getIntegrationById).toHaveBeenCalledWith(
      'o1',
      'provider-account-1',
    );
    expect(integrationService.existsByInternalId).toHaveBeenCalledWith(
      'o1',
      'provider-account-1',
    );
  });

  it('rejects an unknown or cross-organization reconnect target', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'editor',
      permissions: ['channels:update'],
    });
    integrationService.getIntegrationById.mockResolvedValue(null);

    await expect(
      guard.canActivate(
        context({
          user: { id: 'u1' },
          org: { id: 'o1' },
          query: { refresh: 'foreign-channel' },
        }),
      ),
    ).rejects.toThrow(BadRequestException);
    expect(integrationService.existsByInternalId).toHaveBeenCalledWith(
      'o1',
      'foreign-channel',
    );
  });

  it('keeps super-admin RBAC bypass but still validates reconnect ownership', async () => {
    integrationService.getIntegrationById.mockResolvedValue({ id: 'channel-1' });

    await expect(
      guard.canActivate(
        context({
          user: { id: 'u1', isSuperAdmin: true },
          org: { id: 'o1' },
          query: { refresh: 'channel-1' },
        }),
      ),
    ).resolves.toBe(true);
    expect(rolesService.getEffectivePermissions).not.toHaveBeenCalled();
    expect(integrationService.getIntegrationById).toHaveBeenCalledWith('o1', 'channel-1');
  });
});
