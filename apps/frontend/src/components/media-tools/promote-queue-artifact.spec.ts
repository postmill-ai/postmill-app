import { describe, expect, it, vi } from 'vitest';
import { promoteQueueArtifact } from './promote-queue-artifact';

describe('promoteQueueArtifact', () => {
  it('posts the file id and returns the durable library reference', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'file-1', path: '/uploads/file-1.png' }),
    });

    await expect(promoteQueueArtifact(fetch, 'file-1')).resolves.toEqual({
      id: 'file-1',
      path: '/uploads/file-1.png',
    });
    expect(fetch).toHaveBeenCalledWith('/files/file-1/promote-queue-artifact', { method: 'POST' });
  });

  it('rejects when promotion is refused', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) });

    await expect(promoteQueueArtifact(fetch, 'file-1')).rejects.toThrow(
      'Could not save this artifact to Files',
    );
  });
});
