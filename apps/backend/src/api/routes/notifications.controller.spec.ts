import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NotificationsController } from './notifications.controller';

const notifyMediaSaved = vi.fn().mockResolvedValue(undefined);

const controller = new NotificationsController(
  { notifyMediaSaved } as never,
  {} as never,
  {} as never
);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('NotificationsController media-saved', () => {
  it('records the saved rows for the uploading user and their organization', async () => {
    await controller.mediaSaved(
      { id: 'user-1' } as never,
      { id: 'org-1' } as never,
      { files: ['a.png', 'b.png'], total: 3 }
    );

    expect(notifyMediaSaved).toHaveBeenCalledWith({
      orgId: 'org-1',
      userId: 'user-1',
      files: ['a.png', 'b.png'],
      total: 3,
    });
  });
});
