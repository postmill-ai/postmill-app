type PromoteFetch = (
  url: string,
  init?: RequestInit
) => Promise<Pick<Response, 'ok' | 'json'>>;

export async function promoteQueueArtifact(
  fetch: PromoteFetch,
  fileId: string
): Promise<{ id: string; path: string }> {
  const response = await fetch(`/files/${fileId}/promote-queue-artifact`, { method: 'POST' });
  if (!response.ok) throw new Error('Could not save this artifact to Files');
  return response.json() as Promise<{ id: string; path: string }>;
}
