import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/helpers/auth/auth.service', () => ({
  AuthService: { verifyEnterpriseProvisioningJWT: vi.fn() },
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { set: vi.fn() },
}));

import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { EnterpriseController } from './enterprise.controller';

const make = () => {
  const integrationService = {
    deleteChannel: vi.fn().mockResolvedValue({ id: 'channel-1' }),
  };
  const postsService = {
    deletePostsForChannel: vi.fn().mockResolvedValue(undefined),
  };
  const apiKeysService = {
    findActiveByHash: vi.fn().mockResolvedValue({
      organization: { id: 'org-1' },
    }),
  };
  const controller = new EnterpriseController(
    {} as any,
    {} as any,
    apiKeysService as any,
    integrationService as any,
    postsService as any
  );
  return { controller, integrationService, postsService, apiKeysService };
};

describe('EnterpriseController.deleteChannel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(AuthService.verifyEnterpriseProvisioningJWT).mockReturnValue({
      apiKey: 'api-key',
      id: 'channel-1',
    } as any);
  });

  it('cleans up the channel posts before soft-deleting the channel', async () => {
    const { controller, integrationService, postsService } = make();

    await expect(controller.deleteChannel('signed-params')).resolves.toEqual({
      success: true,
    });

    expect(postsService.deletePostsForChannel).toHaveBeenCalledWith(
      'org-1',
      'channel-1'
    );
    expect(integrationService.deleteChannel).toHaveBeenCalledWith(
      'org-1',
      'channel-1'
    );
  });

  it('reports failure and leaves the channel intact when cleanup fails', async () => {
    const { controller, integrationService, postsService } = make();
    postsService.deletePostsForChannel.mockRejectedValue(
      new Error('post cleanup failed')
    );

    await expect(controller.deleteChannel('signed-params')).resolves.toEqual({
      success: false,
    });

    expect(integrationService.deleteChannel).not.toHaveBeenCalled();
  });
});
