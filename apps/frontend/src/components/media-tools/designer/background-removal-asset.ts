export const discardBackgroundRemovalAsset = async (
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  fileId?: string,
): Promise<void> => {
  if (!fileId) return;
  try {
    await fetch(`/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
  } catch {
    // Best-effort cleanup must not block the reviewed design change.
  }
};
