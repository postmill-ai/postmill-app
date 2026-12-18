import { describe, expect, it, vi } from 'vitest';
import { DesignShareService } from './design-share.service';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';

const future = () => new Date(Date.now() + 86400000);
const share = (overrides: Record<string, unknown> = {}) => ({
  id: 'share-1',
  organizationId: 'org-1',
  designId: 'design-1',
  token: 'secret-token',
  enabled: true,
  commentsEnabled: false,
  expiresAt: future(),
  approvedAt: null,
  approvedBy: null,
  comments: [],
  ...overrides,
});

const makeService = () => {
  const repository: Record<string, ReturnType<typeof vi.fn>> = {
    findDesign: vi.fn().mockResolvedValue({ id: 'design-1', organizationId: 'org-1', name: 'D', doc: {} }),
    findShareByDesign: vi.fn().mockResolvedValue(null),
    createShareIfAbsent: vi.fn(),
    updateShare: vi.fn(),
    rotateTokenIfDisabled: vi.fn(),
    disableShare: vi.fn(),
  };
  const service = new DesignShareService(
    repository as any,
    new DesignerDocService(),
    { renderPreviewBuffer: vi.fn() } as any,
  );
  return { repository, service };
};

describe('DesignShareService concurrent enable', () => {
  it('returns one persisted token for concurrent first saves', async () => {
    const { repository, service } = makeService();
    let stored: Record<string, unknown> | null = null;
    repository.findShareByDesign.mockImplementation(async () => stored);
    repository.createShareIfAbsent.mockImplementation(async (_org, _design, data) => {
      if (stored) return null;
      stored = share(data);
      return stored;
    });
    repository.updateShare.mockImplementation(async (_org, _design, data) => {
      stored = { ...(stored ?? {}), ...data };
      return stored;
    });

    const [a, b] = await Promise.all([
      service.saveShare('org-1', 'design-1', {}),
      service.saveShare('org-1', 'design-1', {}),
    ]);

    expect(a.token).toBe(b.token);
    expect(a.token).toBe(stored!.token);
  });

  it('returns one persisted token for concurrent re-enables', async () => {
    const { repository, service } = makeService();
    let stored: Record<string, unknown> = share({ enabled: false, token: 'old-token' });
    repository.findShareByDesign.mockImplementation(async () => stored);
    repository.rotateTokenIfDisabled.mockImplementation(async (_org, _design, data) => {
      if (stored.enabled !== false) return null;
      stored = { ...stored, ...data, approvedAt: null, approvedBy: null };
      return stored;
    });

    const [a, b] = await Promise.all([
      service.saveShare('org-1', 'design-1', { enabled: true }),
      service.saveShare('org-1', 'design-1', { enabled: true }),
    ]);

    expect(a.token).toBe(b.token);
    expect(a.token).not.toBe('old-token');
    expect(a.token).toBe(stored.token);
    expect(repository.updateShare).not.toHaveBeenCalled();
  });

  it('keeps a link revoked when a dialog save (enabled: true) interleaves with a disable', async () => {
    const { repository, service } = makeService();
    let stored = share({ enabled: true });
    repository.findShareByDesign.mockImplementationOnce(async () => {
      const read = { ...stored };
      stored = { ...stored, enabled: false };
      return read;
    });
    repository.findShareByDesign.mockImplementation(async () => stored);
    repository.updateShare.mockImplementation(async (_org, _design, data) => {
      stored = { ...stored, ...data };
      return stored;
    });

    const result = await service.saveShare('org-1', 'design-1', { enabled: true, commentsEnabled: true });

    expect(repository.updateShare.mock.calls[0][2]).not.toHaveProperty('enabled');
    expect(stored.enabled).toBe(false);
    expect(result.enabled).toBe(false);
    expect(repository.rotateTokenIfDisabled).not.toHaveBeenCalled();
  });
});
