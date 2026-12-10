export function isLoopbackBaseURL(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  try {
    return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(baseURL).hostname);
  } catch {
    return false;
  }
}
