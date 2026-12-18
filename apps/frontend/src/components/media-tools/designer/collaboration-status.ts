'use client';

import { useSyncExternalStore } from 'react';
import type { CollaborationUnavailableReason } from './collaboration';

export interface CollaborationStatusSnapshot {
  collabEnabled: boolean;
  collaborationUnavailable: CollaborationUnavailableReason | null;
  connectedCount: number;
}

export interface CollaborationStatusStore {
  getSnapshot: () => CollaborationStatusSnapshot;
  subscribe: (listener: () => void) => () => void;
  update: (patch: Partial<CollaborationStatusSnapshot>) => void;
}

/**
 * Live collaboration status shared between the Designer toolbar and a modal
 * opened from it. Modal children are stored as a static element, so passing
 * status as props snapshots it at open time; a small external store lets an
 * already-open dialog follow socket refusals and peer-count changes.
 */
export const createCollaborationStatusStore = (
  initial: CollaborationStatusSnapshot = {
    collabEnabled: false,
    collaborationUnavailable: null,
    connectedCount: 0,
  },
): CollaborationStatusStore => {
  let snapshot = initial;
  const listeners = new Set<() => void>();

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update: (patch) => {
      const next = { ...snapshot, ...patch };
      if (
        next.collabEnabled === snapshot.collabEnabled &&
        next.collaborationUnavailable === snapshot.collaborationUnavailable &&
        next.connectedCount === snapshot.connectedCount
      ) {
        return;
      }
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
};

export const useCollaborationStatus = (store: CollaborationStatusStore) =>
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
