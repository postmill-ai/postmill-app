export type PostCheckEndpoint = 'valid' | 'preflight';

export function classifyPostCheckEndpoint(rawURL: string): PostCheckEndpoint | null {
  try {
    const match = new URL(rawURL).pathname.match(/^\/(?:api\/)?posts\/(valid|preflight)$/);
    return (match?.[1] as PostCheckEndpoint | undefined) || null;
  } catch {
    return null;
  }
}
