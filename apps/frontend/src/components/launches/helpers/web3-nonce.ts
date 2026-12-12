/**
 * Web3 (Telegram/Warpcast/Moltbook) connect initiation uses the same plain
 * JSON GET as OAuth, so HTTP errors resolve as normal responses. The nonce is
 * an opaque state string, not a URL, but it must be present and non-empty
 * before the provider modal may open: Warpcast splits it immediately and
 * Telegram completes the callback with it.
 */
export type Web3NonceResolution = {
  ok: boolean;
  nonce?: string;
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

export const resolveWeb3Nonce = (
  response: Pick<Response, 'ok'>,
  data: unknown
): Web3NonceResolution => {
  const body =
    data && typeof data === 'object'
      ? (data as Record<string, unknown>)
      : {};

  if (!response.ok || body.err) {
    return { ok: false, message: readMessage(body) };
  }

  if (typeof body.url !== 'string' || !body.url.trim()) {
    return { ok: false, message: readMessage(body) };
  }

  return { ok: true, nonce: body.url.trim() };
};
