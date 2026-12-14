export type FileUsageAction = 'insert' | 'replace' | 'open_in_designer';
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const toUuidV4 = (bytes: Uint8Array) => {
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
};

// The usage endpoint validates actionId with @IsUUID, so the insecure-origin
// fallback must be UUID-shaped too. getRandomValues works on plain HTTP even
// when randomUUID (secure-context only) is unavailable.
const makeActionId = () => {
  try {
    if (typeof window !== 'undefined' && typeof window.crypto?.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
  } catch {}
  try {
    if (typeof window !== 'undefined' && typeof window.crypto?.getRandomValues === 'function') {
      return toUuidV4(window.crypto.getRandomValues(new Uint8Array(16)));
    }
  } catch {}
  const bytes = new Uint8Array(16);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  return toUuidV4(bytes);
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
