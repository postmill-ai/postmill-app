export type FileUsageAction = 'insert' | 'replace' | 'open_in_designer';
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const makeActionId = () => {
  try {
    if (typeof window !== 'undefined' && typeof window.crypto?.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
  } catch {}
  return `usage-${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

export const recordFileUsage = async (
  fetch: Fetch,
  fileId: string,
  action: FileUsageAction,
  actionId = makeActionId()
) => {
  try {
    await fetch(`/files/${fileId}/usage`, {
      method: 'POST',
      body: JSON.stringify({ action, actionId }),
    });
  } catch {
  }
};

export const recordFilesUsage = async (
  fetch: Fetch,
  fileIds: string[],
  action: FileUsageAction
) => {
  await Promise.all(
    [...new Set(fileIds)].map((fileId) => recordFileUsage(fetch, fileId, action))
  );
};
