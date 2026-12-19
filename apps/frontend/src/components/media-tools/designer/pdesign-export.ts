import type { createDesignerStore } from './designer.store';
import { readErrorMessage } from './read-error-message';

type DesignerStoreApi = ReturnType<typeof createDesignerStore>;

export type PdesignExportBlocker = 'no-design' | 'unsaved';

export type PdesignExportResult =
  | { status: 'blocked'; reason: PdesignExportBlocker }
  | { status: 'completed'; artifactUrl: string }
  | { status: 'failed'; message: string };

export interface PdesignExportDeps {
  store: DesignerStoreApi;
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>;
  download: (artifactUrl: string, designName: string) => Promise<void>;
  failedMessage: string;
  timeoutMessage: string;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  timeoutMs?: number;
}

/**
 * The archive is built from the design row, not the live canvas, so an
 * unsaved design must never reach the export job — it would silently ship an
 * older revision. The canvas has to be clean before the POST.
 */
export const pdesignExportBlocker = (state: {
  designId: string | null;
  isDirty: boolean;
}): PdesignExportBlocker | null => {
  if (!state.designId) return 'no-design';
  if (state.isDirty) return 'unsaved';
  return null;
};

export const runPdesignExport = async ({
  store,
  fetchFn,
  download,
  failedMessage,
  timeoutMessage,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  pollMs = 2000,
  timeoutMs = 10 * 60 * 1000,
}: PdesignExportDeps): Promise<PdesignExportResult> => {
  const blocker = pdesignExportBlocker(store.getState());
  if (blocker) return { status: 'blocked', reason: blocker };

  const { designId, designName } = store.getState();
  const deadline = now() + timeoutMs;
  try {
    const startRes = await fetchFn(`/media/designs/${designId}/export`, { method: 'POST' });
    if (!startRes.ok) {
      throw new Error(await readErrorMessage(startRes, failedMessage));
    }
    const startData = await startRes.json().catch(() => null);
    const jobId = startData?.id;
    if (!jobId) throw new Error(failedMessage);

    let artifactUrl: string | undefined;
    for (;;) {
      await wait(pollMs);
      const res = await fetchFn(`/media/designs/export/${jobId}`);
      if (!res.ok) {
        throw new Error(await readErrorMessage(res, failedMessage));
      }
      const data = await res.json().catch(() => null);
      if (data?.status === 'completed') {
        artifactUrl = data.artifactUrl;
        break;
      }
      if (data?.status === 'failed') {
        throw new Error(data?.errorMessage || failedMessage);
      }
      if (now() > deadline) throw new Error(timeoutMessage);
    }
    if (!artifactUrl) throw new Error(failedMessage);

    await download(artifactUrl, designName || 'design');
    return { status: 'completed', artifactUrl };
  } catch (err) {
    return { status: 'failed', message: (err as Error)?.message || failedMessage };
  }
};
