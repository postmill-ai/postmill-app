import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DESIGN_EXPORT_MAX_TRANSIENT_FAILURES,
  DESIGN_EXPORT_RESUME_TTL_MS,
  DesignExportPollError,
  forgetPdesignExportJob,
  recallPdesignExportJob,
  rememberPdesignExportJob,
  waitForDesignExport,
} from './pdesign-export-poll';

const response = (status: number, body: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as unknown as Response;

const makeFetch = (...answers: Array<Response | Error | Promise<never>>) => {
  const fn = vi.fn();
  for (const answer of answers) {
    fn.mockImplementationOnce(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
  }
  return fn;
};

const wait = () => Promise.resolve();

describe('waitForDesignExport', () => {
  it('polls until the job completes and resolves with the artifact URL', async () => {
    const fetchImpl = makeFetch(
      response(200, { status: 'processing' }),
      response(200, { status: 'pending' }),
      response(200, { status: 'completed', artifactUrl: '/uploads/hero.pdesign' })
    );

    await expect(waitForDesignExport({ jobId: 'job-1', fetchImpl, wait })).resolves.toBe(
      '/uploads/hero.pdesign'
    );
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl).toHaveBeenLastCalledWith('/media/designs/export/job-1');
  });

  it('retries through a transient 503 instead of abandoning the job', async () => {
    const fetchImpl = makeFetch(
      response(503, { message: 'upstream unavailable' }),
      response(200, { status: 'completed', artifactUrl: '/uploads/hero.pdesign' })
    );

    await expect(waitForDesignExport({ jobId: 'job-1', fetchImpl, wait })).resolves.toBe(
      '/uploads/hero.pdesign'
    );
  });

  it('retries 429 and network failures the same way', async () => {
    const fetchImpl = makeFetch(
      response(429, {}),
      new Error('network down'),
      response(200, { status: 'completed', artifactUrl: '/uploads/hero.pdesign' })
    );

    await expect(waitForDesignExport({ jobId: 'job-1', fetchImpl, wait })).resolves.toBe(
      '/uploads/hero.pdesign'
    );
  });

  it('gives up with "unavailable" after the transient-failure budget so the job keeps running', async () => {
    const fetchImpl = makeFetch(
      ...Array.from({ length: DESIGN_EXPORT_MAX_TRANSIENT_FAILURES + 1 }, () => new Error('offline'))
    );

    await expect(waitForDesignExport({ jobId: 'job-1', fetchImpl, wait })).rejects.toMatchObject({
      name: 'DesignExportPollError',
      code: 'unavailable',
    });
  });

  it('resets the transient budget after a readable response', async () => {
    const fetchImpl = makeFetch(
      new Error('offline'),
      new Error('offline'),
      new Error('offline'),
      new Error('offline'),
      response(200, { status: 'processing' }),
      response(200, { status: 'completed', artifactUrl: '/uploads/hero.pdesign' })
    );

    // Four failures is the default budget; a good read resets it before it trips.
    await expect(waitForDesignExport({ jobId: 'job-1', fetchImpl, wait })).resolves.toBe(
      '/uploads/hero.pdesign'
    );
  });

  it('treats a non-transient HTTP error as terminal and surfaces the server message', async () => {
    const fetchImpl = makeFetch(response(404, { message: 'No export job found' }));

    await expect(waitForDesignExport({ jobId: 'job-1', fetchImpl, wait })).rejects.toMatchObject({
      code: 'request',
      message: 'No export job found',
    });
  });

  it('treats a job-reported failure as terminal with its error message', async () => {
    const fetchImpl = makeFetch(
      response(200, { status: 'failed', errorMessage: 'Export payload expired' })
    );

    await expect(waitForDesignExport({ jobId: 'job-1', fetchImpl, wait })).rejects.toMatchObject({
      code: 'failed',
      message: 'Export payload expired',
    });
  });

  it('rejects a completed job with no artifact URL', async () => {
    const fetchImpl = makeFetch(response(200, { status: 'completed' }));

    await expect(waitForDesignExport({ jobId: 'job-1', fetchImpl, wait })).rejects.toMatchObject({
      code: 'request',
    });
  });

  it('stops with "timeout" once the poll budget is spent', async () => {
    let clock = 0;
    const fetchImpl = makeFetch(response(200, { status: 'processing' }));

    await expect(
      waitForDesignExport({
        jobId: 'job-1',
        fetchImpl,
        wait: async () => {
          clock += 1000;
        },
        now: () => clock,
        intervalMs: 1000,
        timeoutMs: 2000,
      })
    ).rejects.toMatchObject({ code: 'timeout' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('never leaks a hung status request into the poll timeout', async () => {
    const fetchImpl = vi
      .fn()
      .mockImplementationOnce(() => new Promise<Response>(() => undefined))
      .mockResolvedValueOnce(response(200, { status: 'completed', artifactUrl: '/uploads/hero.pdesign' }));

    await expect(
      waitForDesignExport({
        jobId: 'job-1',
        fetchImpl,
        wait,
        requestTimeoutMs: 1,
        maxTransientFailures: 1,
      })
    ).resolves.toBe('/uploads/hero.pdesign');
  });

  it('encodes the job id in the status path', async () => {
    const fetchImpl = makeFetch(response(200, { status: 'completed', artifactUrl: '/x' }));

    await waitForDesignExport({ jobId: 'job/1?x', fetchImpl, wait });

    expect(fetchImpl).toHaveBeenCalledWith('/media/designs/export/job%2F1%3Fx');
  });

  it('exposes a typed error for callers to branch on', () => {
    const err = new DesignExportPollError('failed', 'boom');
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('failed');
    expect(err.message).toBe('boom');
  });
});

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

describe('remembered .pdesign export jobs', () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
  });

  it('remembers a job per design and forgets it on demand', () => {
    rememberPdesignExportJob('design-1', 'job-1', 1000, storage);
    rememberPdesignExportJob('design-2', 'job-2', 1000, storage);

    expect(recallPdesignExportJob('design-1', 1000, storage)).toEqual({
      jobId: 'job-1',
      startedAt: 1000,
    });
    expect(recallPdesignExportJob('design-2', 1000, storage)?.jobId).toBe('job-2');

    forgetPdesignExportJob('design-1', storage);
    expect(recallPdesignExportJob('design-1', 1000, storage)).toBeNull();
    expect(recallPdesignExportJob('design-2', 1000, storage)?.jobId).toBe('job-2');
  });

  it('stores the saved design revision with the remembered job', () => {
    rememberPdesignExportJob('design-1', 'job-1', 1000, storage, 'rev-1');

    expect(recallPdesignExportJob('design-1', 1000, storage)).toEqual({
      jobId: 'job-1',
      startedAt: 1000,
      revision: 'rev-1',
    });
  });

  it('expires a job after the resume window so a stale id cannot wedge exports', () => {
    rememberPdesignExportJob('design-1', 'job-1', 1000, storage);

    expect(
      recallPdesignExportJob('design-1', 1000 + DESIGN_EXPORT_RESUME_TTL_MS, storage)
    ).toBeNull();
  });

  it('treats unreadable or blocked storage as "no pending job"', () => {
    expect(recallPdesignExportJob('design-1', 1000, null)).toBeNull();
    expect(() => rememberPdesignExportJob('design-1', 'job-1', 1000, null)).not.toThrow();
    expect(() => forgetPdesignExportJob('design-1', null)).not.toThrow();

    storage.setItem('postmill:pdesign-export-jobs', '{not json');
    expect(recallPdesignExportJob('design-1', 1000, storage)).toBeNull();
  });
});
