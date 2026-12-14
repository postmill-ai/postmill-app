import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NotificationsController } from './notifications.controller';

const notifyMediaSaved = vi.fn().mockResolvedValue(undefined);
const deleteNotification = vi.fn().mockResolvedValue(undefined);

const controller = new NotificationsController(
  { notifyMediaSaved, deleteNotification } as never,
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

describe('NotificationsController delete', () => {
  it('scopes the soft delete to the caller so a private row is unreachable', async () => {
    await controller.deleteNotification(
      { id: 'user-1' } as never,
      { id: 'org-1' } as never,
      'notif-1'
    );

    expect(deleteNotification).toHaveBeenCalledWith('notif-1', 'org-1', 'user-1');
  });
});
