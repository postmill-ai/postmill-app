import { describe, expect, it, vi } from 'vitest';
import { NotificationsController } from './notifications.controller';

describe('NotificationsController — media save failure report', () => {
  it('stores the failure for the authenticated user in the current organization', async () => {
    const notifyMediaSaveFailed = vi.fn().mockResolvedValue(undefined);
    const controller = new NotificationsController(
      { notifyMediaSaveFailed } as any,
      {} as any,
      {} as any
    );

    const result = await controller.mediaSaveFailed(
      { id: 'user-1' } as any,
      { id: 'org-1' } as any,
      { files: ['asset.png'], total: 4, status: 402 }
    );

    expect(result).toEqual({ success: true });
    expect(notifyMediaSaveFailed).toHaveBeenCalledWith({
      orgId: 'org-1',
      userId: 'user-1',
      files: ['asset.png'],
      total: 4,
      status: 402,
    });
  });
});
