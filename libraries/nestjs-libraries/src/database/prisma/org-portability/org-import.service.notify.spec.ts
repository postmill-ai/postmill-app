import { describe, expect, it, vi } from 'vitest';
import { OrgImportService } from './org-import.service';

const makeService = (notificationService: { notify: ReturnType<typeof vi.fn> }) => {
  const service = Object.create(OrgImportService.prototype) as any;
  service._notifications = notificationService;
  service._logger = { warn: vi.fn() };
  return service;
};

describe('OrgImportService import outcome notices', () => {
  it('leaves the initiator an in-app notice when the background import completes', async () => {
    const notify = vi.fn(async () => undefined);
    const service = makeService({ notify });

    await service._notifyImportOutcome('job-1', 'org-1', 'user-1', 'completed');

    expect(notify).toHaveBeenCalledWith({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Organization import finished',
      message: expect.stringContaining('setup is complete'),
      link: '/dashboard',
      metadata: { orgImportJobId: 'job-1', outcome: 'completed' },
      targetUserIds: ['user-1'],
      inAppTargetUserId: 'user-1',
      channels: { email: false, push: false, inApp: true },
    });
  });

  it('tells the initiator when the background import fails', async () => {
    const notify = vi.fn(async () => undefined);
    const service = makeService({ notify });

    await service._notifyImportOutcome('job-2', 'org-1', 'user-1', 'failed', 'Archive checksum changed');

    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'org-1',
      category: 'announcements',
      title: 'Organization import failed',
      message: expect.stringContaining('Archive checksum changed'),
      link: '/setup',
      metadata: { orgImportJobId: 'job-2', outcome: 'failed' },
      targetUserIds: ['user-1'],
      inAppTargetUserId: 'user-1',
      channels: { email: false, push: false, inApp: true },
    }));
  });

  it('never changes the import result when the notification itself fails', async () => {
    const notify = vi.fn(async () => {
      throw new Error('notifications offline');
    });
    const service = makeService({ notify });

    await expect(
      service._notifyImportOutcome('job-3', 'org-1', 'user-1', 'completed'),
    ).resolves.toBeUndefined();
    expect(service._logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('completed notification failed: notifications offline'),
    );
  });
});
