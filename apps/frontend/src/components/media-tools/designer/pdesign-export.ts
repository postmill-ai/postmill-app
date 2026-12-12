import type { createDesignerStore } from './designer.store';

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

  const designId = store.getState().designId;
  const deadline = now() + timeoutMs;
  try {
    const startRes = await fetchFn(`/media/designs/${designId}/export`, { method: 'POST' });
    const startData = await startRes.json().catch(() => null);
    if (!startRes.ok) {
      throw new Error(startData?.message || failedMessage);
    }
    const jobId = startData?.id;
    if (!jobId) throw new Error(failedMessage);

    let artifactUrl: string | undefined;
    for (;;) {
      await wait(pollMs);
      const res = await fetchFn(`/media/designs/export/${jobId}`);
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.message || failedMessage);
      }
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

    await download(artifactUrl, store.getState().designName || 'design');
    return { status: 'completed', artifactUrl };
  } catch (err) {
    return { status: 'failed', message: (err as Error)?.message || failedMessage };
  }
};
