import { describe, expect, it, vi } from 'vitest';
import { runPdesignExport } from './pdesign-export-flow';
import {
  DesignExportPollError,
  recallPdesignExportJob,
  rememberPdesignExportJob,
} from './pdesign-export-poll';

class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length() {
    return this.data.size;
  }
  clear(): void {
    this.data.clear();
  }
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

const response = (status: number, body: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as unknown as Response;

const setup = (fetchImpl: (url: string, options?: RequestInit) => Promise<Response>) => {
  const storage = new MemoryStorage();
  const download = vi.fn(async () => undefined);
  return { storage, download, fetchImpl };
};

describe('runPdesignExport', () => {
  it('enqueues, polls and downloads a fresh export', async () => {
    const fetchImpl = vi.fn(async () => response(200, { id: 'job-1' }));
    const { storage, download } = setup(fetchImpl);
    const poll = vi.fn(async () => '/uploads/hero.pdesign');

    await expect(
      runPdesignExport({ designId: 'd1', fetchImpl, download, poll, storage, now: () => 1000 })
    ).resolves.toBe('downloaded');

    expect(fetchImpl).toHaveBeenCalledWith('/media/designs/d1/export', { method: 'POST' });
    expect(poll).toHaveBeenCalledWith({ jobId: 'job-1', fetchImpl });
    expect(download).toHaveBeenCalledWith('/uploads/hero.pdesign');
    expect(recallPdesignExportJob('d1', 1000, storage)).toBeNull();
  });

  it('resumes a remembered job instead of creating a second artifact', async () => {
    const fetchImpl = vi.fn(async () => response(500, {}));
    const { storage, download } = setup(fetchImpl);
    rememberPdesignExportJob('d1', 'job-old', 1000, storage);
    const poll = vi.fn(async () => '/uploads/old.pdesign');

    await expect(
      runPdesignExport({ designId: 'd1', fetchImpl, download, poll, storage, now: () => 2000 })
    ).resolves.toBe('downloaded');

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(poll).toHaveBeenCalledWith({ jobId: 'job-old', fetchImpl });
    expect(download).toHaveBeenCalledWith('/uploads/old.pdesign');
    expect(recallPdesignExportJob('d1', 2000, storage)).toBeNull();
  });

  it('starts a new export after the design revision changed instead of resuming the old job', async () => {
    const fetchImpl = vi.fn(async () => response(200, { id: 'job-new' }));
    const { storage, download } = setup(fetchImpl);
    rememberPdesignExportJob('d1', 'job-old', 1000, storage, 'rev-1');
    const poll = vi.fn(async () => '/uploads/new.pdesign');

    await expect(
      runPdesignExport({
        designId: 'd1',
        revision: 'rev-2',
        fetchImpl,
        download,
        poll,
        storage,
        now: () => 2000,
      })
    ).resolves.toBe('downloaded');

    expect(fetchImpl).toHaveBeenCalledWith('/media/designs/d1/export', { method: 'POST' });
    expect(poll).toHaveBeenCalledWith({ jobId: 'job-new', fetchImpl });
    expect(poll).not.toHaveBeenCalledWith({ jobId: 'job-old', fetchImpl });
    expect(download).toHaveBeenCalledWith('/uploads/new.pdesign');
    expect(recallPdesignExportJob('d1', 2000, storage)).toBeNull();
  });

  it('resumes a remembered job when the design revision is unchanged', async () => {
    const fetchImpl = vi.fn(async () => response(500, {}));
    const { storage, download } = setup(fetchImpl);
    rememberPdesignExportJob('d1', 'job-old', 1000, storage, 'rev-1');
    const poll = vi.fn(async () => '/uploads/old.pdesign');

    await expect(
      runPdesignExport({
        designId: 'd1',
        revision: 'rev-1',
        fetchImpl,
        download,
        poll,
        storage,
        now: () => 2000,
      })
    ).resolves.toBe('downloaded');

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(poll).toHaveBeenCalledWith({ jobId: 'job-old', fetchImpl });
    expect(download).toHaveBeenCalledWith('/uploads/old.pdesign');
    expect(recallPdesignExportJob('d1', 2000, storage)).toBeNull();
  });

  it('keeps a resumed completed job remembered when the artifact download fails', async () => {
    const fetchImpl = vi.fn(async () => response(500, {}));
    const { storage, download } = setup(fetchImpl);
    rememberPdesignExportJob('d1', 'job-old', 1000, storage);
    const poll = vi.fn(async () => '/uploads/old.pdesign');
    download.mockRejectedValueOnce(new Error('Download failed'));

    await expect(
      runPdesignExport({ designId: 'd1', fetchImpl, download, poll, storage, now: () => 2000 })
    ).rejects.toThrow('Download failed');

    // The completed artifact must stay resumable, not be abandoned for a
    // second export that would write another Files copy.
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledWith('/uploads/old.pdesign');
    expect(recallPdesignExportJob('d1', 2000, storage)?.jobId).toBe('job-old');
  });

  it('keeps a fresh completed job remembered when the artifact download fails', async () => {
    const fetchImpl = vi.fn(async () => response(200, { id: 'job-1' }));
    const { storage, download } = setup(fetchImpl);
    const poll = vi.fn(async () => '/uploads/hero.pdesign');
    download.mockRejectedValueOnce(new Error('Download failed'));

    await expect(
      runPdesignExport({ designId: 'd1', fetchImpl, download, poll, storage, now: () => 1000 })
    ).rejects.toThrow('Download failed');

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(recallPdesignExportJob('d1', 1000, storage)?.jobId).toBe('job-1');
  });

  it('keeps a remembered job on an unexpected poll error', async () => {
    const fetchImpl = vi.fn(async () => response(500, {}));
    const { storage, download } = setup(fetchImpl);
    rememberPdesignExportJob('d1', 'job-old', 1000, storage);
    const poll = vi.fn(async () => {
      throw new Error('unexpected');
    });

    await expect(
      runPdesignExport({ designId: 'd1', fetchImpl, download, poll, storage, now: () => 2000 })
    ).rejects.toThrow('unexpected');

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(recallPdesignExportJob('d1', 2000, storage)?.jobId).toBe('job-old');
  });

  it('replaces a remembered job that already failed', async () => {
    const fetchImpl = vi.fn(async () => response(200, { id: 'job-new' }));
    const { storage, download } = setup(fetchImpl);
    rememberPdesignExportJob('d1', 'job-old', 1000, storage);
    const poll = vi
      .fn()
      .mockRejectedValueOnce(new DesignExportPollError('failed', 'Export error'))
      .mockResolvedValueOnce('/uploads/new.pdesign');

    await expect(
      runPdesignExport({ designId: 'd1', fetchImpl, download, poll, storage, now: () => 2000 })
    ).resolves.toBe('downloaded');

    expect(fetchImpl).toHaveBeenCalledWith('/media/designs/d1/export', { method: 'POST' });
    expect(poll).toHaveBeenLastCalledWith({ jobId: 'job-new', fetchImpl });
    expect(download).toHaveBeenCalledWith('/uploads/new.pdesign');
  });

  it('reports background and keeps the job when the poll gives up on a live job', async () => {
    const fetchImpl = vi.fn(async () => response(200, { id: 'job-1' }));
    const { storage, download } = setup(fetchImpl);
    const poll = vi.fn(async () => {
      throw new DesignExportPollError('unavailable');
    });

    await expect(
      runPdesignExport({ designId: 'd1', fetchImpl, download, poll, storage, now: () => 1000 })
    ).resolves.toBe('background');

    expect(download).not.toHaveBeenCalled();
    // Kept so a later Export click resumes it rather than duplicating the work.
    expect(recallPdesignExportJob('d1', 1000, storage)?.jobId).toBe('job-1');
  });

  it('reports background when a resumed job times out client-side', async () => {
    const fetchImpl = vi.fn(async () => response(200, { id: 'job-new' }));
    const { storage, download } = setup(fetchImpl);
    rememberPdesignExportJob('d1', 'job-old', 1000, storage);
    const poll = vi.fn(async () => {
      throw new DesignExportPollError('timeout');
    });

    await expect(
      runPdesignExport({ designId: 'd1', fetchImpl, download, poll, storage, now: () => 2000 })
    ).resolves.toBe('background');

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(recallPdesignExportJob('d1', 2000, storage)?.jobId).toBe('job-old');
  });

  it('forgets a job that failed and rethrows the terminal error', async () => {
    const fetchImpl = vi.fn(async () => response(200, { id: 'job-1' }));
    const { storage, download } = setup(fetchImpl);
    const poll = vi.fn(async () => {
      throw new DesignExportPollError('failed', 'Assets were deleted');
    });

    await expect(
      runPdesignExport({ designId: 'd1', fetchImpl, download, poll, storage, now: () => 1000 })
    ).rejects.toMatchObject({ code: 'failed', message: 'Assets were deleted' });

    expect(download).not.toHaveBeenCalled();
    expect(recallPdesignExportJob('d1', 1000, storage)).toBeNull();
  });

  it('surfaces the enqueue error message', async () => {
    const fetchImpl = vi.fn(async () => response(404, { message: 'Design not found' }));
    const { storage, download } = setup(fetchImpl);

    await expect(
      runPdesignExport({ designId: 'd1', fetchImpl, download, poll: vi.fn(), storage })
    ).rejects.toThrow('Design not found');
    expect(download).not.toHaveBeenCalled();
  });

  it('localizes a throttled enqueue body instead of leaking the framework string', async () => {
    const fetchImpl = vi.fn(async () =>
      response(429, { statusCode: 429, message: 'ThrottlerException: Too Many Requests' })
    );
    const { storage, download } = setup(fetchImpl);

    let message = '';
    try {
      await runPdesignExport({ designId: 'd1', fetchImpl, download, poll: vi.fn(), storage });
    } catch (err) {
      message = (err as Error).message;
    }

    expect(message).toMatch(/too many requests/i);
    expect(message).not.toContain('ThrottlerException');
    expect(download).not.toHaveBeenCalled();
  });

  it('rejects an enqueue response without a job id', async () => {
    const fetchImpl = vi.fn(async () => response(200, {}));
    const { storage, download } = setup(fetchImpl);

    await expect(
      runPdesignExport({ designId: 'd1', fetchImpl, download, poll: vi.fn(), storage })
    ).rejects.toMatchObject({ message: '' });
    expect(download).not.toHaveBeenCalled();
  });
});
