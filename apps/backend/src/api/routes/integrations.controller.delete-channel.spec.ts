import { describe, it, expect, vi } from 'vitest';
import { IntegrationsController } from './integrations.controller';

const org = { id: 'org-1' } as any;

const make = () => {
  const integrationService = {
    deleteChannel: vi.fn().mockResolvedValue({ id: 'channel-1' }),
  };
  const postsService = {
    deletePostsForChannel: vi.fn().mockResolvedValue(undefined),
  };
  const manager = {
    invalidateIntegrationListCache: vi.fn().mockResolvedValue(undefined),
  };
  const controller = new IntegrationsController(
    manager as any,
    integrationService as any,
    postsService as any,
    {} as any,
    {} as any
  );
  return { controller, integrationService, postsService, manager };
};

describe('IntegrationsController.deleteChannel', () => {
  it('cleans up the channel posts before soft-deleting the channel', async () => {
    const { controller, integrationService, postsService, manager } = make();

    await expect(
      controller.deleteChannel(org, { id: 'channel-1' } as any)
    ).resolves.toEqual({ id: 'channel-1' });

    expect(postsService.deletePostsForChannel).toHaveBeenCalledWith(
      'org-1',
      'channel-1'
    );
    expect(integrationService.deleteChannel).toHaveBeenCalledWith(
      'org-1',
      'channel-1'
    );
    expect(manager.invalidateIntegrationListCache).toHaveBeenCalledWith('org-1');
  });

  it('surfaces post cleanup failures and leaves the channel intact', async () => {
    const { controller, integrationService, postsService, manager } = make();
    postsService.deletePostsForChannel.mockRejectedValue(
      new Error('post cleanup failed')
    );

    await expect(
      controller.deleteChannel(org, { id: 'channel-1' } as any)
    ).rejects.toThrow('post cleanup failed');

    expect(integrationService.deleteChannel).not.toHaveBeenCalled();
    expect(manager.invalidateIntegrationListCache).not.toHaveBeenCalled();
  });
});
