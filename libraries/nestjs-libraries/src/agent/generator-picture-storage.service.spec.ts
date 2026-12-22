import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GeneratorPictureStorageService } from './generator-picture-storage.service';

vi.mock('@postmill-ai/helpers/billing/payments.env', () => ({
  billingEnabled: vi.fn(() => true),
}));

describe('GeneratorPictureStorageService', () => {
  const org = { id: 'org-1' } as any;
  let rolesService: { getEffectivePermissions: ReturnType<typeof vi.fn> };
  let usersService: { getUserById: ReturnType<typeof vi.fn> };
  let subscriptionService: {
    getSubscriptionByOrganizationId: ReturnType<typeof vi.fn>;
  };
  let aiMediaService: { hasHostedStorageHeadroom: ReturnType<typeof vi.fn> };
  let service: GeneratorPictureStorageService;

  beforeEach(() => {
    vi.clearAllMocks();
    rolesService = {
      getEffectivePermissions: vi.fn().mockResolvedValue({
        permissions: ['posts:create', 'media:create'],
      }),
    };
    usersService = {
      getUserById: vi.fn().mockResolvedValue({ id: 'user-1', isSuperAdmin: false }),
    };
    subscriptionService = {
      getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(null),
    };
    aiMediaService = {
      hasHostedStorageHeadroom: vi.fn().mockResolvedValue(true),
    };
    service = new GeneratorPictureStorageService(
      rolesService as any,
      usersService as any,
      subscriptionService as any,
      aiMediaService as any
    );
  });

  it('allows members with media:create, STORAGE, and hosted headroom', async () => {
    await expect(service.resolve(org, 'user-1')).resolves.toEqual({
      storeArtifact: true,
    });
    expect(usersService.getUserById).toHaveBeenCalledWith('user-1');
    expect(rolesService.getEffectivePermissions).toHaveBeenCalledWith('org-1', 'user-1');
    expect(aiMediaService.hasHostedStorageHeadroom).toHaveBeenCalledWith('org-1');
  });

  it('denies members without media:create or media:manage before plan checks', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      permissions: ['posts:create'],
    });

    await expect(service.resolve(org, 'user-1')).resolves.toEqual({
      storeArtifact: false,
      skipReason: 'media-permission',
    });
    expect(subscriptionService.getSubscriptionByOrganizationId).not.toHaveBeenCalled();
    expect(aiMediaService.hasHostedStorageHeadroom).not.toHaveBeenCalled();
  });

  it('denies an effective storage_gb override of zero', async () => {
    subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'STARTER',
      totalChannels: 1,
      extraStorageGb: 0,
      extraVideoExports: 0,
      extraChannels: 0,
      extraTeamMembers: 0,
      extraPosts: 0,
      extraBrandKits: 0,
      extraWebhooks: 0,
      extraCompetitors: 0,
      limitOverrides: { storage_gb: 0 },
    });

    await expect(service.resolve(org, 'user-1')).resolves.toEqual({
      storeArtifact: false,
      skipReason: 'storage-plan',
    });
    expect(aiMediaService.hasHostedStorageHeadroom).not.toHaveBeenCalled();
  });

  it('denies picture generation when hosted headroom is exhausted', async () => {
    aiMediaService.hasHostedStorageHeadroom.mockResolvedValue(false);

    await expect(service.resolve(org, 'user-1')).resolves.toEqual({
      storeArtifact: false,
      skipReason: 'storage-quota',
    });
  });

  it('fails closed with a visible reason when eligibility cannot be resolved', async () => {
    usersService.getUserById.mockRejectedValue(new Error('database unavailable'));

    await expect(service.resolve(org, 'user-1')).resolves.toEqual({
      storeArtifact: false,
      skipReason: 'storage-unavailable',
    });
  });

  it('requires an identified member', async () => {
    await expect(service.resolve(org)).resolves.toEqual({
      storeArtifact: false,
      skipReason: 'media-permission',
    });
    expect(usersService.getUserById).not.toHaveBeenCalled();
  });

  it('keeps the super-admin RBAC bypass while retaining plan checks', async () => {
    usersService.getUserById.mockResolvedValue({ id: 'admin-1', isSuperAdmin: true });

    await expect(service.resolve(org, 'admin-1')).resolves.toEqual({
      storeArtifact: true,
    });
    expect(rolesService.getEffectivePermissions).not.toHaveBeenCalled();
    expect(subscriptionService.getSubscriptionByOrganizationId).toHaveBeenCalledWith('org-1');
  });
});
