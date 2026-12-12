'use client';
import {
  getStorage,
  storageGet,
  storageRemove,
  storageSet,
} from '@postmill-ai/frontend/lib/safe-storage';
import { sameOriginPath } from '@postmill-ai/frontend/lib/return-url';

import { useSearchParams } from 'next/navigation';
import { FC, useCallback, useEffect } from 'react';

// Post-authentication destinations live in localStorage because activation and
// password-reset links open in a brand-new tab, which never receives the
// originating tab's sessionStorage. Each destination is stored under its own
// key, by authentication attempt, and only the attempt id stays in
// sessionStorage. A tab can therefore consume its own destination without
// overwriting or consuming a concurrent flow's. Only an activation or
// password-reset tab — which started no flow of its own — adopts the newest
// unexpired destination from the registration that sent the email.
const RETURN_URL_RECORD_PREFIX = 'returnUrl:destination:';
const RETURN_URL_ATTEMPT_STORAGE_KEY = 'returnUrl:attempt';
// An abandoned destination must not redirect a much later, unrelated sign-in.
const RETURN_URL_TTL_MS = 30 * 60 * 1000;
const EMAIL_LINK_PATH = /^\/auth\/(?:activate|forgot)\/[^/?#]+/;

interface ReturnUrlRecord {
  url: string;
  expiresAt: number;
}

const recordKey = (attemptId: string) => `${RETURN_URL_RECORD_PREFIX}${attemptId}`;

const isRecord = (value: unknown): value is ReturnUrlRecord => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Partial<ReturnUrlRecord>;
  return typeof record.url === 'string' && typeof record.expiresAt === 'number';
};

const readRecord = (attemptId: string): ReturnUrlRecord | null => {
  const raw = storageGet('local', recordKey(attemptId));
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const writeRecord = (attemptId: string, record: ReturnUrlRecord) => {
  storageSet('local', recordKey(attemptId), JSON.stringify(record));
};

const removeRecord = (attemptId: string) => {
  storageRemove('local', recordKey(attemptId));
};

const readLiveRecords = (now = Date.now()): Map<string, ReturnUrlRecord> => {
  const live = new Map<string, ReturnUrlRecord>();
  const storage = getStorage('local');
  if (!storage) {
    return live;
  }
  // Snapshot the keys first: pruning removes entries while iterating.
  const keys: string[] = [];
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(RETURN_URL_RECORD_PREFIX)) {
        keys.push(key);
      }
    }
  } catch {
    return live;
  }
  for (const key of keys) {
    let record: ReturnUrlRecord | null = null;
    try {
      const parsed = JSON.parse(storage.getItem(key) ?? 'null') as unknown;
      record = isRecord(parsed) ? parsed : null;
    } catch {
      record = null;
    }
    if (record && record.expiresAt > now) {
      live.set(key.slice(RETURN_URL_RECORD_PREFIX.length), record);
    } else {
      storageRemove('local', key);
    }
  }
  return live;
};

const readAttemptId = (): string | null =>
  storageGet('session', RETURN_URL_ATTEMPT_STORAGE_KEY);

const writeAttemptId = (attemptId: string) => {
  storageSet('session', RETURN_URL_ATTEMPT_STORAGE_KEY, attemptId);
};

const clearAttemptId = () => {
  storageRemove('session', RETURN_URL_ATTEMPT_STORAGE_KEY);
};

const createAttemptId = (): string => {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* fall through to the timestamp fallback */
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

const parkReturnUrl = (url: string) => {
  let attemptId = readAttemptId();
  // Revisiting the same destination within one flow keeps its attempt id so a
  // popup that captured it can still claim this destination. A different
  // destination in the same tab is a new flow; drop the old record so a later
  // sign-in cannot resurrect it.
  if (!attemptId || readRecord(attemptId)?.url !== url) {
    if (attemptId) {
      removeRecord(attemptId);
    }
    attemptId = createAttemptId();
  }
  writeRecord(attemptId, { url, expiresAt: Date.now() + RETURN_URL_TTL_MS });
  writeAttemptId(attemptId);
};

const takeRecord = (attemptId: string): string | null => {
  const record = readRecord(attemptId);
  // Expired or malformed records are removed; a live one is consumed.
  if (!record || record.expiresAt <= Date.now()) {
    removeRecord(attemptId);
    return null;
  }
  removeRecord(attemptId);
  return record.url;
};

const claimNewestRecord = () => {
  // Only an activation or password-reset tab adopts a destination, and only
  // when it has no attempt of its own. Writing the id (rather than consuming
  // the record) binds the following sign-in to the registration flow.
  if (readAttemptId() || !EMAIL_LINK_PATH.test(window.location.pathname)) {
    return;
  }
  const records = readLiveRecords();
  let newestId: string | null = null;
  let newest: ReturnUrlRecord | null = null;
  for (const [attemptId, record] of records) {
    if (!newest || record.expiresAt > newest.expiresAt) {
      newestId = attemptId;
      newest = record;
    }
  }
  if (newestId && newest) {
    writeAttemptId(newestId);
  }
};

const ReturnUrlComponent: FC = () => {
  const params = useSearchParams();
  const url = params.get('returnUrl');
  useEffect(() => {
    // Only a same-origin destination is parked (and it is stored as a path so
    // an absolute URL on our origin never leaks the origin into the value).
    // Without a valid one an already-parked destination is left alone: moving
    // between auth pages must not drop the page the visitor originally wanted.
    const destination = sameOriginPath(url, window.location.origin);
    if (destination) {
      parkReturnUrl(destination);
      return;
    }
    // An activation or password-reset link opens a new tab: adopt the
    // destination parked when the account was registered. Other auth pages do
    // nothing, so a plain sign-in cannot consume another flow's destination.
    claimNewestRecord();
  }, [url]);
  return null;
};
export const useReturnUrl = () => {
  return {
    getAndClear: useCallback((attemptId?: string | null) => {
      // `null` means the caller started without a parked destination; it must
      // not fall through and consume whatever another flow parked afterwards.
      if (attemptId === null) {
        return null;
      }
      if (attemptId !== undefined) {
        const url = takeRecord(attemptId);
        if (readAttemptId() === attemptId) {
          clearAttemptId();
        }
        return url;
      }
      // No attempt id supplied: claim one first when this tab is an activation
      // or password-reset page (ReturnUrlComponent may mount after the
      // activation POST answers), then stay scoped to this tab's attempt.
      claimNewestRecord();
      const storedAttemptId = readAttemptId();
      if (!storedAttemptId) {
        return null;
      }
      const url = takeRecord(storedAttemptId);
      clearAttemptId();
      return url;
    }, []),
    getAttemptId: useCallback(() => readAttemptId(), []),
  };
};
export default ReturnUrlComponent;
