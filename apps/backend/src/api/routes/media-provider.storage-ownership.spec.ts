import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';

import { MediaProviderController } from './media-provider.controller';

const org = { id: 'org-1' } as any;

// Ownership + the synthetic `__virtual_local__` translation live in
// OrgMediaProviderSettingsService (see org-media-provider-settings.service.spec.ts).
// The controller is a thin pass-through: it must forward the payload unchanged so the
// service can validate ownership and normalize the LOCAL sentinel before persistence.
function makeController() {
  const setStorage = vi.fn().mockResolvedValue({ identifier: 'openai', success: true });
  const controller = new MediaProviderController({ setStorage } as any);
  return { controller, setStorage };
}

describe('MediaProviderController.setStorage', () => {
  beforeEach(() => vi.clearAllMocks());

  it('delegates a real storage provider binding to the service', async () => {
    const { controller, setStorage } = makeController();

    const result = await controller.setStorage(org, 'openai', {
      storageProviderId: 'store-1',
      storageRootFolderId: 'folder-1',
    });

    expect(setStorage).toHaveBeenCalledWith('org-1', 'openai', {
      storageProviderId: 'store-1',
      storageRootFolderId: 'folder-1',
    });
    expect(result).toEqual({ identifier: 'openai', success: true });
  });

  it('forwards the synthetic local selection so the service can normalize it', async () => {
    const { controller, setStorage } = makeController();

    await controller.setStorage(org, 'openai', { storageProviderId: '__virtual_local__' });

    expect(setStorage).toHaveBeenCalledWith('org-1', 'openai', {
      storageProviderId: '__virtual_local__',
    });
  });

  it('propagates the service ownership rejection', async () => {
    const { controller, setStorage } = makeController();
    setStorage.mockRejectedValue(
      new BadRequestException('storageProviderId does not belong to this organization'),
    );

    await expect(
      controller.setStorage(org, 'openai', { storageProviderId: 'store-other' }),
    ).rejects.toThrow(BadRequestException);
  });
});
