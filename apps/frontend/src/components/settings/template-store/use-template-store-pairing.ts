'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';

export interface TemplateStorePairingResult {
  paired: boolean;
  accountName?: string;
  scopes?: string[];
  reason?: 'organization_mismatch' | 'access_denied';
  returnTo: string;
  storeOrigin: string;
  ts?: number;
}

const STORAGE_KEY = 'postmill:template-store-pairing';
const MESSAGE_TYPE = 'postmill:template-store-pairing';
const POPUP_NAME = 'postmill-template-store';

export function signalTemplateStorePairing(result: TemplateStorePairingResult) {
  const signal = { ...result, ts: Date.now() };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(signal));
  } catch {
    // postMessage still delivers the result when storage is unavailable.
  }
  try {
    if (window.opener && window.opener !== window) {
      window.opener.postMessage({ type: MESSAGE_TYPE, ...signal }, window.location.origin);
    }
  } catch {
    // The storage fallback survives COOP-severed popup openers.
  }
  return signal;
}

export function useTemplateStorePairing() {
  const fetch = useFetch();
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<TemplateStorePairingResult | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanupRef.current?.(), []);

  const start = useCallback(async (returnTo = '/settings/templates') => {
    cleanupRef.current?.();
    setError('');
    setResult(null);
    let url: string;
    try {
      const response = await fetch('/template-store/pairing/start', {
        method: 'POST',
        body: JSON.stringify({ returnTo }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.url) {
        setError(body?.error === 'configuration_required'
          ? 'configuration_required'
          : body?.error === 'install_unreachable'
            ? 'install_unreachable'
            : 'start_failed');
        return;
      }
      url = body.url;
    } catch {
      setError('start_failed');
      return;
    }

    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {}
    const startedAt = Date.now();
    const popup = window.open(url, POPUP_NAME, 'width=640,height=760,popup');
    if (!popup) {
      window.location.assign(url);
      return;
    }
    setWaiting(true);

    const finish = (signal: TemplateStorePairingResult) => {
      cleanup();
      setWaiting(false);
      setResult(signal);
      try {
        window.localStorage.removeItem(STORAGE_KEY);
      } catch {}
    };
    const readStorage = () => {
      try {
        const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || 'null') as TemplateStorePairingResult | null;
        if (parsed?.ts && parsed.ts >= startedAt) finish(parsed);
      } catch {}
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY || !event.newValue) return;
      try {
        const parsed = JSON.parse(event.newValue) as TemplateStorePairingResult;
        if (parsed.ts && parsed.ts >= startedAt) finish(parsed);
      } catch {}
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.data?.type !== MESSAGE_TYPE) return;
      const { type: _type, ...signal } = event.data;
      finish(signal as TemplateStorePairingResult);
    };
    const poll = window.setInterval(() => {
      readStorage();
      if (Date.now() - startedAt > 10 * 60 * 1000) {
        cleanup();
        setWaiting(false);
        setError('cancelled');
      }
    }, 1000);
    const cleanup = () => {
      window.clearInterval(poll);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('message', onMessage);
      cleanupRef.current = null;
    };
    cleanupRef.current = cleanup;
    window.addEventListener('storage', onStorage);
    window.addEventListener('message', onMessage);
  }, [fetch]);

  return {
    start,
    waiting,
    error,
    result,
    cancel: useCallback(() => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      setWaiting(false);
    }, []),
    clearResult: () => setResult(null),
  };
}
