'use client';

import { useCallback, useEffect, useState } from 'react';
import { GuidedTourPreferences } from './types';

export const GUIDED_TOUR_STORAGE_PREFIX = 'guided_tours_v1:';
const CHANGE_EVENT = 'guided-tour-preferences-change';
const defaultPreferences: GuidedTourPreferences = { disabled: false, seen: [] };

const storageKey = (userId: string) => `${GUIDED_TOUR_STORAGE_PREFIX}${userId}`;

export function parseGuidedTourPreferences(raw: string | null): GuidedTourPreferences {
  if (!raw) return defaultPreferences;
  try {
    const parsed = JSON.parse(raw) as Partial<GuidedTourPreferences>;
    if (!parsed || typeof parsed !== 'object') return defaultPreferences;
    return {
      disabled: parsed.disabled === true,
      seen: Array.isArray(parsed.seen)
        ? parsed.seen.filter((id): id is string => typeof id === 'string')
        : [],
    };
  } catch {
    return defaultPreferences;
  }
}

function readPreferences(userId: string) {
  if (typeof window === 'undefined') return defaultPreferences;
  try {
    return parseGuidedTourPreferences(localStorage.getItem(storageKey(userId)));
  } catch {
    return defaultPreferences;
  }
}

function writePreferences(userId: string, preferences: GuidedTourPreferences) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(preferences));
    window.dispatchEvent(
      new CustomEvent(CHANGE_EVENT, { detail: { key: storageKey(userId) } })
    );
  } catch {
    return;
  }
}

export const useGuidedTourPreferences = (userId?: string) => {
  const [preferences, setPreferences] =
    useState<GuidedTourPreferences>(defaultPreferences);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!userId) {
      const frame = requestAnimationFrame(() => {
        setPreferences(defaultPreferences);
        setLoadedKey(null);
      });
      return () => cancelAnimationFrame(frame);
    }
    const key = storageKey(userId);
    const update = () => {
      setPreferences(readPreferences(userId));
      setLoadedKey(key);
    };
    const onChange = (event: Event) => {
      if ((event as CustomEvent<{ key?: string }>).detail?.key === key) update();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === key) update();
    };
    const frame = requestAnimationFrame(update);
    window.addEventListener(CHANGE_EVENT, onChange);
    window.addEventListener('storage', onStorage);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener(CHANGE_EVENT, onChange);
      window.removeEventListener('storage', onStorage);
    };
  }, [userId]);

  const updatePreferences = useCallback(
    (update: (current: GuidedTourPreferences) => GuidedTourPreferences) => {
      if (!userId) return;
      const next = update(readPreferences(userId));
      setPreferences(next);
      setLoadedKey(storageKey(userId));
      writePreferences(userId, next);
    },
    [userId]
  );

  const markSeen = useCallback(
    (id: string) => {
      updatePreferences((current) =>
        current.seen.includes(id)
          ? current
          : { ...current, seen: [...current.seen, id] }
      );
    },
    [updatePreferences]
  );

  const setDisabled = useCallback(
    (disabled: boolean) => {
      updatePreferences((current) => ({ ...current, disabled }));
    },
    [updatePreferences]
  );

  return {
    preferences,
    loaded: !!userId && loadedKey === storageKey(userId),
    markSeen,
    setDisabled,
  };
};
