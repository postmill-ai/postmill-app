/**
 * Drives one `.pdesign` export from the Designer surface.
 *
 * Resumes a still-remembered job before enqueuing a new one (a retry must not
 * stack a second artifact in Files), keeps polling through transient status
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

export interface RunPdesignExportDeps {
  designId: string;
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

export const runPdesignExport = async ({
  designId,
  fetchImpl,
  download,
  poll = waitForDesignExport,
  storage,
  now,
}: RunPdesignExportDeps): Promise<PdesignExportOutcome> => {
  const recall = () => recallPdesignExportJob(designId, now?.(), storage);
  const remember = (jobId: string) => rememberPdesignExportJob(designId, jobId, now?.(), storage);
  const forget = () => forgetPdesignExportJob(designId, storage);

  const pending = recall();
  if (pending) {
    try {
      const artifactUrl = await poll({ jobId: pending.jobId, fetchImpl });
      forget();
      await download(artifactUrl);
      return 'downloaded';
    } catch (err) {
      if (isBackgroundPollError(err)) {
        // Keep the job remembered: the server still owns it and will notify.
        return 'background';
      }
      // A failed/expired job is safe to replace — this click wants a file.
      forget();
    }
  }

  const startRes = await fetchImpl(`/media/designs/${encodeURIComponent(designId)}/export`, {
    method: 'POST',
  });
  const startData = await startRes.json().catch(() => null);
  if (!startRes.ok) {
    throw new Error(startData?.message || '');
  }
  const jobId = startData?.id;
  if (typeof jobId !== 'string' || !jobId) {
    throw new Error('');
  }
  remember(jobId);

  try {
    const artifactUrl = await poll({ jobId, fetchImpl });
    forget();
    await download(artifactUrl);
    return 'downloaded';
  } catch (err) {
    if (isBackgroundPollError(err)) {
      return 'background';
    }
    forget();
    throw err;
  }
};
