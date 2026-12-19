/**
 * The OAuth-start endpoint is a plain JSON GET, so the fetch wrapper resolves
 * HTTP error responses instead of throwing. Consumers must therefore read the
 * status and body together: a 400 from an invalid instance URL, a 429, or a
 * provider `{ err: true }` envelope all arrive as normal responses.
 */
export type OAuthStartResolution = {
  ok: boolean;
  url?: string;
  message?: string;
};

const readMessage = (body: Record<string, unknown>): string | undefined => {
  const message = body.message;
  if (typeof message === 'string' && message.trim()) {
    return message.trim();
  }
  if (Array.isArray(message)) {
    const first = message.find(
      (item) => typeof item === 'string' && item.trim()
    );
    return typeof first === 'string' ? first.trim() : undefined;
  }
  return undefined;
};

/**
 * A connectable URL is an absolute http(s) URL. Anything else — a missing
 * value, a bare OAuth state, a relative path — must never be navigated to,
 * opened externally, or copied as an invite link.
 */
export const isConnectableUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

export const resolveOAuthStart = (
  response: Pick<Response, 'ok'>,
  data: unknown
): OAuthStartResolution => {
  const body =
    data && typeof data === 'object'
      ? (data as Record<string, unknown>)
      : {};

  if (!response.ok || body.err) {
    return { ok: false, message: readMessage(body) };
  }

  if (!isConnectableUrl(body.url)) {
    return { ok: false, message: readMessage(body) };
  }

  return { ok: true, url: body.url };
};
