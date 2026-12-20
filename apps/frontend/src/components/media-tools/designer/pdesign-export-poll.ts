/**
 * Resumable status polling for the async `.pdesign` export job.
 *
 * The Designer used to abandon the export on the first non-OK status poll, so a
 * 429/5xx/network blip left the still-running server job with no way to tell
 * the user it finished. This helper keeps polling through transient failures
 * and only gives up with a typed `DesignExportPollError` the caller can turn
 * into a "still running in the background" notice. A successfully enqueued job
 * is also remembered per design (with the saved revision it was built from) so
 * a retry of the same revision resumes it instead of creating a second
 * artifact in Files.
 */

import { readErrorMessage } from './read-error-message';

export type DesignExportPollCode = 'failed' | 'timeout' | 'unavailable' | 'request';

export class DesignExportPollError extends Error {
  constructor(
    readonly code: DesignExportPollCode,
    message = ''
  ) {
    super(message);
    this.name = 'DesignExportPollError';
  }
}

export const DESIGN_EXPORT_POLL_INTERVAL_MS = 2000;
export const DESIGN_EXPORT_POLL_TIMEOUT_MS = 10 * 60 * 1000;
export const DESIGN_EXPORT_REQUEST_TIMEOUT_MS = 20 * 1000;
export const DESIGN_EXPORT_MAX_TRANSIENT_FAILURES = 4;
/** How long a remembered job can be resumed before it is considered abandoned. */
export const DESIGN_EXPORT_RESUME_TTL_MS = 15 * 60 * 1000;

export interface DesignExportStatusResponse {
  status?: string;
  artifactUrl?: string;
  errorMessage?: string;
  message?: string;
}

export interface WaitForDesignExportOptions {
  jobId: string;
  fetchImpl: (url: string) => Promise<Response>;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  intervalMs?: number;
  timeoutMs?: number;
  requestTimeoutMs?: number;
  maxTransientFailures?: number;
}

/** 408/425/429/5xx are worth retrying; other HTTP errors are terminal. */
const isTransientStatus = (status: number): boolean =>
  status === 408 || status === 425 || status === 429 || status >= 500;

const defaultWait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Resolve `null` when the request outlives the per-poll budget. */
const withRequestTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const statusPath = (jobId: string): string =>
  `/media/designs/export/${encodeURIComponent(jobId)}`;

/**
 * Poll until the job reaches a terminal state and resolve with its artifact
 * URL. Throws a `DesignExportPollError` describing why polling stopped.
 */
export const waitForDesignExport = async ({
  jobId,
  fetchImpl,
  wait = defaultWait,
  now = Date.now,
  intervalMs = DESIGN_EXPORT_POLL_INTERVAL_MS,
  timeoutMs = DESIGN_EXPORT_POLL_TIMEOUT_MS,
  requestTimeoutMs = DESIGN_EXPORT_REQUEST_TIMEOUT_MS,
  maxTransientFailures = DESIGN_EXPORT_MAX_TRANSIENT_FAILURES,
}: WaitForDesignExportOptions): Promise<string> => {
  const deadline = now() + timeoutMs;
  let transientFailures = 0;

  const transient = (): void => {
    transientFailures += 1;
    if (transientFailures > maxTransientFailures) {
      throw new DesignExportPollError('unavailable');
    }
  };

  for (;;) {
    if (now() >= deadline) {
      throw new DesignExportPollError('timeout');
    }
    await wait(intervalMs);

    let response: Response | null = null;
    try {
      response = await withRequestTimeout(fetchImpl(statusPath(jobId)), requestTimeoutMs);
    } catch {
      response = null;
    }
    // A timed-out or rejected request is a connection problem, not an answer.
    if (!response) {
      transient();
      continue;
    }

    if (!response.ok) {
      if (isTransientStatus(response.status)) {
        transient();
        continue;
      }
      throw new DesignExportPollError('request', await readErrorMessage(response, ''));
    }

    const data = (await response.json().catch(() => null)) as DesignExportStatusResponse | null;
    if (!data || typeof data.status !== 'string') {
      // A 2xx with an unreadable body is a proxy/truncation blip, not a job state.
      transient();
      continue;
    }

    transientFailures = 0;
    if (data.status === 'completed') {
      if (!data.artifactUrl) {
        throw new DesignExportPollError('request');
      }
      return data.artifactUrl;
    }
    if (data.status === 'failed') {
      throw new DesignExportPollError('failed', data.errorMessage || '');
    }
  }
};

interface PendingExportJob {
  jobId: string;
  startedAt: number;
  /** Saved design revision when the job was enqueued. Missing on older entries. */
  revision?: string | null;
}

const STORAGE_KEY = 'postmill:pdesign-export-jobs';

const browserStorage = (): Storage | null => {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    // Blocked storage (private mode / sandbox) must never break exporting.
    return null;
  }
};

const readJobs = (storage: Storage | null): Record<string, PendingExportJob> => {
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, PendingExportJob>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

const writeJobs = (storage: Storage | null, jobs: Record<string, PendingExportJob>): void => {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(jobs));
  } catch {
    // Quota/privacy failures are non-fatal — the server notification still lands.
  }
};

const pruneExpired = (
  jobs: Record<string, PendingExportJob>,
  now: number
): Record<string, PendingExportJob> => {
  const live: Record<string, PendingExportJob> = {};
  for (const [designId, entry] of Object.entries(jobs)) {
    if (entry && typeof entry.jobId === 'string' && now - entry.startedAt < DESIGN_EXPORT_RESUME_TTL_MS) {
      live[designId] = entry;
    }
  }
  return live;
};

/** Remember the job so another Export click resumes it instead of duplicating it. */
export const rememberPdesignExportJob = (
  designId: string,
  jobId: string,
  now = Date.now(),
  storage: Storage | null = browserStorage(),
  revision: string | null = null
): void => {
  const jobs = pruneExpired(readJobs(storage), now);
  const entry: PendingExportJob = { jobId, startedAt: now };
  if (revision != null) entry.revision = revision;
  jobs[designId] = entry;
  writeJobs(storage, jobs);
};

export const recallPdesignExportJob = (
  designId: string,
  now = Date.now(),
  storage: Storage | null = browserStorage()
): PendingExportJob | null => {
  const jobs = pruneExpired(readJobs(storage), now);
  writeJobs(storage, jobs);
  return jobs[designId] ?? null;
};

export const forgetPdesignExportJob = (
  designId: string,
  storage: Storage | null = browserStorage()
): void => {
  const jobs = readJobs(storage);
  if (!(designId in jobs)) return;
  delete jobs[designId];
  writeJobs(storage, jobs);
};
