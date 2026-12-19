/**
 * Drives one `.pdesign` export from the Designer surface.
 *
 * Resumes a still-remembered job when the saved design revision is unchanged
 * (a retry must not stack a second artifact in Files); an edited and re-saved
 * design starts a new job instead of downloading the older artifact. Keeps polling through transient status
 * failures, and reports `background` when the poll had to stop while the
 * server job keeps running — the in-app notification is the durable signal in
 * that case.
 */
import {
  DesignExportPollError,
  forgetPdesignExportJob,
  recallPdesignExportJob,
  rememberPdesignExportJob,
  waitForDesignExport,
} from './pdesign-export-poll';
import { readErrorMessage } from './read-error-message';

export interface RunPdesignExportDeps {
  designId: string;
  /** Saved design revision at enqueue time; resuming requires the same value. */
  revision?: string | null;
  fetchImpl: (url: string, options?: RequestInit) => Promise<Response>;
  download: (artifactUrl: string) => Promise<void>;
  /** Test seams. */
  poll?: typeof waitForDesignExport;
  storage?: Storage | null;
  now?: () => number;
}

export type PdesignExportOutcome = 'downloaded' | 'background';

const isBackgroundPollError = (err: unknown): boolean =>
  err instanceof DesignExportPollError &&
  (err.code === 'unavailable' || err.code === 'timeout');

/** Only an explicit job verdict may retire a remembered job. */
const isTerminalPollVerdict = (err: unknown): err is DesignExportPollError =>
  err instanceof DesignExportPollError && (err.code === 'failed' || err.code === 'request');

export const runPdesignExport = async ({
  designId,
  revision = null,
  fetchImpl,
  download,
  poll = waitForDesignExport,
  storage,
  now,
}: RunPdesignExportDeps): Promise<PdesignExportOutcome> => {
  const recall = () => recallPdesignExportJob(designId, now?.(), storage);
  const remember = (jobId: string) =>
    rememberPdesignExportJob(designId, jobId, now?.(), storage, revision);
  const forget = () => forgetPdesignExportJob(designId, storage);

  const startNewExport = async (): Promise<PdesignExportOutcome> => {
    const startRes = await fetchImpl(`/media/designs/${encodeURIComponent(designId)}/export`, {
      method: 'POST',
    });
    if (!startRes.ok) {
      throw new Error(await readErrorMessage(startRes, ''));
    }
    const startData = await startRes.json().catch(() => null);
    const jobId = startData?.id;
    if (typeof jobId !== 'string' || !jobId) {
      throw new Error('');
    }
    remember(jobId);

    let artifactUrl: string;
    try {
      artifactUrl = await poll({ jobId, fetchImpl });
    } catch (err) {
      if (isBackgroundPollError(err)) {
        return 'background';
      }
      if (isTerminalPollVerdict(err)) forget();
      throw err;
    }

    await download(artifactUrl);
    forget();
    return 'downloaded';
  };

  const pending = recall();
  if (pending && (pending.revision ?? null) === revision) {
    // Only the poll can decide the remembered job is unusable. A download
    // failure must leave the completed job in place, otherwise the next click
    // enqueues a second export and writes another Files copy.
    let artifactUrl: string;
    try {
      artifactUrl = await poll({ jobId: pending.jobId, fetchImpl });
    } catch (err) {
      if (isBackgroundPollError(err)) {
        // Keep the job remembered: the server still owns it and will notify.
        return 'background';
      }
      if (!isTerminalPollVerdict(err)) throw err;
      // A failed/expired job is safe to replace — this click wants a file.
      forget();
      return startNewExport();
    }

    await download(artifactUrl);
    forget();
    return 'downloaded';
  }

  // A remembered job for another saved revision cannot produce this revision's
  // artifact; drop it and enqueue a fresh export for the current design.
  if (pending) forget();

  return startNewExport();
};
