import type { DesignerDoc, createDesignerStore } from './designer.store';
import { isBlankDoc } from './designer-doc-blank';
import * as Sentry from '@sentry/nextjs';

type DesignerStoreApi = ReturnType<typeof createDesignerStore>;

export interface PreviewUpload {
  previewFileId?: string;
  previewDataUrl?: string;
}

export interface DesignConflictVersion {
  id: string;
  name: string;
  doc: DesignerDoc;
  updatedAt: string;
  batch?: { id: string; name: string } | null;
  folder?: { id: string; name: string } | null;
  isUserNamed?: boolean;
}

export interface DesignConflictResolution {
  choice: 'reload' | 'keep';
  /** Localized name for the safety version created by Keep my version. */
  versionName?: string;
}

export interface DesignAutosaveDeps {
  store: DesignerStoreApi;
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>;
  uploadPreview: (doc: DesignerDoc) => Promise<PreviewUpload>;
  resolveConflict?: (
    latest: DesignConflictVersion
  ) => Promise<'reload' | 'keep' | DesignConflictResolution>;
  /**
   * While collaboration is on, any 409 retries against the fetched revision
   * silently: the Yjs room already carries the peers' shared edits, so the
   * dialog would only interrupt the user. This also hides a conflict caused by
   * a writer outside the room (the `designerDesign` agent tool, another tab),
   * but that writer keeps its own revision and gets the dialog on its next
   * save; #940 snapshots agent overwrites in the meantime. Read through a
   * function so toggling collaboration does not rebuild the autosave.
   */
  isCollabEnabled?: () => boolean;
}

export type SaveResult = 'persisted' | 'skipped' | 'failed';

class DesignSaveConflict extends Error {
  constructor(readonly preview: PreviewUpload = {}) {
    super('Design changed since it was loaded');
  }
}

const newestRevision = (
  ...revisions: Array<string | null | undefined>
): string | null => {
  let newest: string | null = null;
  let newestTime = Number.NEGATIVE_INFINITY;
  for (const revision of revisions) {
    if (!revision) continue;
    const time = Date.parse(revision);
    if (Number.isNaN(time)) {
      if (!newest) newest = revision;
      continue;
    }
    if (time > newestTime) {
      newest = revision;
      newestTime = time;
    }
  }
  return newest;
};

/**
 * A failed autosave used to throw a bare 'Autosave PUT failed' — the server's
 * actual reason (e.g. the DesignerDoc validation issues on a 400) never
 * reached anyone, so a design whose doc tripped a schema rule failed EVERY
 * save forever with no way to find out why. Pull the message — and any
 * validation issue paths — out of the response body and report it: the pill
 * stays generic, but the console and Sentry now carry the cause.
 */
const autosaveError = async (
  res: Response,
  fallback: string
): Promise<Error> => {
  let message = fallback;
  try {
    const body = await res.json();
    const base =
      typeof body?.message === 'string' && body.message
        ? body.message
        : Array.isArray(body?.message)
          ? body.message
              .filter((m: unknown): m is string => typeof m === 'string')
              .join(' ')
          : typeof body?.error === 'string' && body.error
            ? body.error
            : fallback;
    const issues = Array.isArray(body?.issues)
      ? body.issues
          .slice(0, 5)
          .map(
            (i: { path?: unknown; message?: unknown }) =>
              `${Array.isArray(i?.path) ? i.path.join('.') : ''}: ${i?.message}`
          )
          .join('; ')
      : '';
    message = issues ? `${base} (${issues})` : base;
  } catch {
    // Non-JSON error body — keep the fallback.
  }
  const err = new Error(`${fallback}: ${res.status} ${message}`);
  console.error(err.message);
  Sentry.captureException(err);
  return err;
};

/**
 * Autosave runs on a store subscription, not on render: a trailing debounce
 * watches doc AND name (the PUT carries both, so a pure rename must wake the
 * same pipeline), and a create landing its id re-fires the save so the PUT
 * cycle picks up the latest doc (it no-ops on a clean store). Moving it out
 * of React is what lets the root stop subscribing to `doc`.
 *
 * `prev` is advanced BEFORE any branch runs: the designId branch calls save()
 * synchronously, and save()'s setSaving() re-fires this subscriber
 * re-entrantly — a stale prev would see the same designId transition again
 * and recurse until the stack blows (Sentry APP-18).
 */
export const createAutosaveSubscription = (
  store: DesignerStoreApi,
  designAutosave: DesignAutosave,
  debounceMs = 2000
): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let prev = store.getState();
  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const schedule = () => {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      const s = store.getState();
      if (s.isDirty && s.gestureDepth === 0) designAutosave.save(s.doc);
    }, debounceMs);
  };
  const unsubscribe = store.subscribe((state) => {
    const prevState = prev;
    prev = state;
    if (state.doc !== prevState.doc || state.designName !== prevState.designName) {
      if (state.gestureDepth > 0) clearTimer();
      else schedule();
    } else if (state.gestureDepth === 0 && prevState.gestureDepth > 0) {
      if (state.isDirty) schedule();
    } else if (
      state.previewRevision !== prevState.previewRevision &&
      !state.isPreviewing &&
      state.isDirty &&
      state.gestureDepth === 0
    ) {
      schedule();
    } else if (
      state.designId !== prevState.designId &&
      state.designId &&
      state.gestureDepth === 0
    ) {
      designAutosave.save(state.doc);
    }
  });
  return () => {
    const hasPendingSave = timer !== null;
    unsubscribe();
    clearTimer();
    const state = store.getState();
    if (hasPendingSave && state.isDirty && state.gestureDepth === 0) {
      designAutosave.save(state.doc);
    }
  };
};

export interface DesignAutosave {
  /**
   * Debounced-doc entry point. First edit on a brand-new design POSTs it once
   * (there is no id for the PUT cycle yet); afterwards every call PUTs. A
   * pristine doc (not dirty) is never persisted, and neither is a dirty but
   * still-blank doc with no designId yet (never POST a create for an
   * untouched canvas).
   */
  save: (sentDoc: DesignerDoc) => void;
  /** Manual Save: bypass debounce, idle capture, retry pause, and queued writes. 409s use the conflict flow instead. */
  saveNow: (sentDoc: DesignerDoc) => Promise<SaveResult>;
  /**
   * Create the design once and resolve to its id. Concurrent callers in the
   * same design session share the in-flight POST, so Cmd+S mid-create cannot
   * mint a duplicate design.
   */
  ensureCreated: () => Promise<string>;
  /** The in-flight create promise, or null when idle. */
  createInFlight: () => Promise<string> | null;
  /**
   * Invalidate writes captured before a version restore. A save still waiting
   * on its preview must not PUT the pre-restore document after the restore
   * request has overwritten it on the server. Scoped to one design, so a
   * pending write for another design in the same session is unaffected.
   */
  invalidatePendingWrites: (designId?: string) => void;
  /**
   * Persist the restored document through the normal save queue, after any
   * still-settling write, resolving when this write settles. The store is
   * marked saved only if this write actually adopts the restored doc.
   */
  persistRestored: (sentDoc: DesignerDoc) => Promise<SaveResult>;
}

export const createDesignAutosave = ({
  store,
  fetchFn,
  uploadPreview,
  resolveConflict,
  isCollabEnabled = () => false,
}: DesignAutosaveDeps): DesignAutosave => {
  type SaveRequest = {
    designId: string | null;
    session: number;
    sentDoc: DesignerDoc;
    sentName: string;
    isUserNamed: boolean;
    expectedUpdatedAt: string | null;
    immediate: boolean;
    networkStarted: boolean;
    /** Bumped by invalidatePendingWrites; older requests are dropped unsent. */
    epoch: number;
    /** Preview upload already attached to a rejected PUT, reused on conflict retry. */
    preview?: PreviewUpload;
  };
  class StaleWriteError extends Error {}
  type PendingSave = {
    name: string;
    started: boolean;
    request: SaveRequest;
    promise: Promise<SaveResult>;
  };
  type SaveQueue = {
    designId: string | null;
    session: number;
    tail: Promise<unknown>;
    pending: Map<DesignerDoc, PendingSave[]>;
    createPromise: Promise<string> | null;
    createDoc: DesignerDoc | null;
  };
  type RetryState = {
    timer: ReturnType<typeof setTimeout> | null;
    attempt: number;
    consecutiveFailures: number;
    pausedOn: SaveRequest | null;
    lastFailed: { doc: DesignerDoc; name: string; preview: PreviewUpload } | null;
  };
  const newSaveQueue = (session: number): SaveQueue => ({
    designId: null,
    session,
    tail: Promise.resolve(),
    pending: new Map(),
    createPromise: null,
    createDoc: null,
  });
  const newRetryState = (): RetryState => ({
    timer: null,
    attempt: 0,
    consecutiveFailures: 0,
    pausedOn: null,
    lastFailed: null,
  });
  const setBounded = <K, V>(map: Map<K, V>, key: K, value: V) => {
    map.delete(key);
    map.set(key, value);
    if (map.size > 25) map.delete(map.keys().next().value as K);
  };
  const designQueues = new Map<string, SaveQueue>();
  let activeNewQueue = newSaveQueue(store.getState().designSession);
  const createdDesignIds = new WeakMap<DesignerDoc, { id: string; session: number }>();
  const lastPersistedDocs = new Map<string, DesignerDoc>();
  const savedRevisions = new Map<string, string>();
  const revisionKey = (request: SaveRequest & { designId: string }) => `${request.session}:${request.designId}`;
  let writeSequence = 0;
  const writeEpochs = new Map<string, number>();
  const epochKey = (request: SaveRequest) => request.designId ?? `new:${request.session}`;
  const epochFor = (designId: string | null, session: number) =>
    writeEpochs.get(designId ?? `new:${session}`) ?? 0;
  const isStaleWrite = (request: SaveRequest) =>
    request.epoch !== (writeEpochs.get(epochKey(request)) ?? 0);
  const latestWriteStarted = new Map<string, number>();
  const latestSuccessfulWrites = new Map<string, {
    sequence: number;
    request: SaveRequest & { designId: string };
  }>();
  const retryStates = new Map<string, RetryState>();
  let activeWrites = 0;
  const MAX_CONSECUTIVE_FAILURES = 5;
  const SAVE_REQUEST_TIMEOUT_MS = 120000;
  const saveTimeoutFor = (body?: string) => Math.max(
    SAVE_REQUEST_TIMEOUT_MS,
    30000 + Math.ceil((body?.length ?? 0) * 0.008)
  );

  const beginSaving = () => {
    activeWrites += 1;
    store.getState().setSaving(true);
  };
  const endSaving = () => {
    activeWrites = Math.max(0, activeWrites - 1);
    if (activeWrites === 0) store.getState().setSaving(false);
  };
  const isCurrentDesign = (request: SaveRequest) => {
    const state = store.getState();
    return state.designId === request.designId && state.designSession === request.session;
  };
  const retryKey = (request: SaveRequest) => request.designId ?? `new:${request.session}`;
  const retryStateFor = (request: SaveRequest) => {
    const key = retryKey(request);
    let state = retryStates.get(key);
    if (!state) {
      state = newRetryState();
      setBounded(retryStates, key, state);
    }
    return state;
  };

  type PreviewTask = { promise: Promise<PreviewUpload>; start: () => void };
  const previewTasks = new Map<DesignerDoc, PreviewTask>();
  const schedulePreview = (work: () => void) => {
    if (typeof globalThis.requestIdleCallback === 'function') {
      const id = globalThis.requestIdleCallback(work, { timeout: 1000 });
      return () => globalThis.cancelIdleCallback(id);
    }
    const id = setTimeout(work, 0);
    return () => clearTimeout(id);
  };
  const previewFor = (doc: DesignerDoc, immediate: boolean): Promise<PreviewUpload> => {
    if (doc.mode === 'video') return Promise.resolve({});
    const existing = previewTasks.get(doc);
    if (existing) {
      if (immediate) existing.start();
      return existing.promise;
    }
    let cancelIdle = () => {};
    let started = false;
    let resolveTask: (preview: PreviewUpload) => void = () => {};
    const promise = new Promise<PreviewUpload>((resolve) => {
      resolveTask = resolve;
    });
    const start = () => {
      if (started) return;
      started = true;
      cancelIdle();
      uploadPreview(doc).then(resolveTask, () => resolveTask({}));
    };
    const task = { promise, start };
    previewTasks.set(doc, task);
    if (immediate) start();
    else cancelIdle = schedulePreview(start);
    return promise;
  };

  const clearRetry = (request: SaveRequest) => {
    const state = retryStateFor(request);
    if (state.timer) clearTimeout(state.timer);
    retryStates.delete(retryKey(request));
  };

  const trashPreview = (preview: PreviewUpload) => {
    if (!preview.previewFileId) return;
    fetchFn(`/files/${preview.previewFileId}/trash`, { method: 'POST' }).catch(() => {});
  };

  const resumeImmediate = (request: SaveRequest) => {
    const state = retryStateFor(request);
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.attempt = 0;
    state.consecutiveFailures = 0;
    state.pausedOn = null;
    if (isCurrentDesign(request)) store.getState().setSaveRetryPaused(false);
  };

  const scheduleRetry = (request: SaveRequest) => {
    const state = retryStateFor(request);
    if (isCurrentDesign(request)) store.getState().setSaveFailed(true);
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      state.pausedOn = request;
      if (isCurrentDesign(request)) store.getState().setSaveRetryPaused(true);
      return;
    }
    if (state.timer) return;
    const delay = Math.min(30000, 2000 * 2 ** state.attempt);
    state.attempt += 1;
    state.timer = setTimeout(() => {
      state.timer = null;
      const s = store.getState();
      if (isCurrentDesign(request)) {
        if (!s.isDirty) {
          s.setSaveFailed(false);
          clearRetry(request);
          return;
        }
        enqueueSave({ ...request, sentDoc: s.doc, sentName: s.designName, networkStarted: false });
        return;
      }
      enqueueSave(request);
    }, delay);
  };

  const notePersisted = (request: SaveRequest) => {
    clearRetry(request);
    if (!isCurrentDesign(request)) return;
    const s = store.getState();
    s.setSaveFailed(false);
    s.setSaveRetryPaused(false);
  };

  const retainPreview = (sentDoc: DesignerDoc, persistedDoc: DesignerDoc) => {
    const task = previewTasks.get(sentDoc);
    previewTasks.clear();
    if (task) previewTasks.set(persistedDoc, task);
  };

  const queueFor = (request: SaveRequest): SaveQueue => {
    if (request.designId) {
      let queue = designQueues.get(request.designId);
      if (!queue) {
        queue = newSaveQueue(request.session);
        queue.designId = request.designId;
        designQueues.set(request.designId, queue);
      }
      return queue;
    }
    if (activeNewQueue.designId || activeNewQueue.session !== request.session) {
      activeNewQueue = newSaveQueue(request.session);
    }
    return activeNewQueue;
  };

  const enqueueSave = (request: SaveRequest, force = false): Promise<SaveResult> => {
    const queue = queueFor(request);
    const pending = queue.pending.get(request.sentDoc) ?? [];
    // An invalidated entry will be dropped unsent, so joining it would silently
    // swallow this request — the failed-restore recovery save is the reason a
    // fresh write must be queued for the current document.
    const existing = force
      ? undefined
      : pending.find((entry) => entry.name === request.sentName && !isStaleWrite(entry.request));
    if (existing) {
      if (request.immediate) previewTasks.get(request.sentDoc)?.start();
      return existing.promise;
    }
    const entry: PendingSave = {
      name: request.sentName,
      started: false,
      request,
      promise: Promise.resolve<SaveResult>('skipped'),
    };
    const promise = queue.tail.then(() => {
      entry.started = true;
      return persist(request);
    });
    entry.promise = promise;
    queue.pending.set(request.sentDoc, [...pending, entry]);
    queue.tail = promise.then(
      (result) => {
        if (result === 'failed') scheduleRetry(request);
      },
      () => {}
    );
    const settled = () => {
      const current = queue.pending.get(request.sentDoc) ?? [];
      const remaining = current.filter((candidate) => candidate !== entry);
      if (remaining.length) queue.pending.set(request.sentDoc, remaining);
      else queue.pending.delete(request.sentDoc);
      if (queue.designId && !queue.pending.size && !queue.createPromise) {
        designQueues.delete(queue.designId);
      }
    };
    promise.then(settled, settled);
    return promise;
  };

  const withTimeout = <T,>(
    promise: Promise<T>,
    timeoutMs: number,
    onTimeout?: () => void
  ): Promise<T> => {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        onTimeout?.();
        reject(new Error('Design save timed out'));
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer!));
  };

  const fetchWithTimeout = async (url: string, init: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const body = typeof init.body === 'string' ? init.body : undefined;
    return withTimeout(
      fetchFn(url, { ...init, signal: controller.signal }),
      saveTimeoutFor(body),
      () => controller.abort()
    );
  };

  const previewResultFor = async (
    doc: DesignerDoc,
    immediate: boolean
  ): Promise<PreviewUpload> => {
    const preview = previewFor(doc, immediate);
    return withTimeout(
      preview,
      SAVE_REQUEST_TIMEOUT_MS,
      () => {
        if (previewTasks.get(doc)?.promise === preview) previewTasks.delete(doc);
      }
    ).catch(() => ({}));
  };

  const ensureCreatedFor = (request: SaveRequest): Promise<string> => {
    const { sentDoc, sentName, immediate } = request;
    const state = store.getState();
    const created = createdDesignIds.get(sentDoc);
    const existing = request.designId ??
      (created?.session === request.session ? created.id : null) ??
      (state.designSession === request.session && state.doc === sentDoc ? state.designId : null);
    if (existing) return Promise.resolve(existing);
    const queue = queueFor(request);
    if (queue.createPromise) {
      if (immediate && queue.createDoc) previewTasks.get(queue.createDoc)?.start();
      return queue.createPromise;
    }
    queue.createDoc = sentDoc;
    beginSaving();
    const promise = (async () => {
      try {
        const failed = retryStateFor(request).lastFailed;
        const { previewFileId, previewDataUrl } = sentDoc.mode === 'video'
          ? {} as PreviewUpload
          : failed && failed.doc === sentDoc && failed.name === sentName
            ? failed.preview
            : await previewResultFor(sentDoc, immediate);
        const payload: Record<string, unknown> = {
          name: sentName,
          doc: sentDoc,
          width: sentDoc.outputs[0]?.width,
          height: sentDoc.outputs[0]?.height,
          isUserNamed: request.isUserNamed,
        };
        if (previewFileId) payload.previewFileId = previewFileId;
        else if (previewDataUrl) payload.previewDataUrl = previewDataUrl;
        let res: Response;
        try {
          request.networkStarted = true;
          const body = JSON.stringify(payload);
          res = await fetchWithTimeout('/media/designs', {
            method: 'POST',
            body,
          });
        } catch (err) {
          retryStateFor(request).lastFailed = {
            doc: sentDoc,
            name: sentName,
            preview: { previewFileId, previewDataUrl },
          };
          throw err;
        }
        if (!res.ok) {
          retryStateFor(request).lastFailed = {
            doc: sentDoc,
            name: sentName,
            preview: { previewFileId, previewDataUrl },
          };
          throw await autosaveError(res, 'Autosave create failed');
        }
        const data = await res.json();
        const designId = data.id as string;
        const persistedDoc = data.doc as DesignerDoc | undefined;
        if (typeof data.updatedAt === 'string') {
          setBounded(savedRevisions, `${request.session}:${designId}`, data.updatedAt);
        }
        createdDesignIds.set(sentDoc, { id: designId, session: request.session });
        queue.designId = designId;
        designQueues.set(designId, queue);
        const before = store.getState();
        if (before.designSession === request.session && !before.designId) {
          before.setDesignId(designId);
        }
        const after = store.getState();
        let retainedDoc = persistedDoc ?? sentDoc;
        if (after.designSession === request.session && after.designId === designId) {
          createdDesignIds.set(after.doc, { id: designId, session: request.session });
          if (after.doc === sentDoc && after.designName === sentName) {
            if (persistedDoc) after.adoptPersistedDoc(sentDoc, persistedDoc);
            retainedDoc = store.getState().doc;
            store.getState().markSaved(typeof data.updatedAt === 'string' ? data.updatedAt : undefined);
            if (activeWrites > 1) store.getState().setSaving(true);
          }
        }
        setBounded(lastPersistedDocs, designId, retainedDoc);
        retainPreview(sentDoc, retainedDoc);
        clearRetry(request);
        notePersisted({ ...request, designId });
        return designId;
      } finally {
        if (queue.createPromise === promise) {
          queue.createPromise = null;
          queue.createDoc = null;
        }
        endSaving();
      }
    })();
    queue.createPromise = promise;
    return promise;
  };

  const ensureCreated = (): Promise<string> => {
    const state = store.getState();
    return ensureCreatedFor({
      designId: state.designId,
      session: state.designSession,
      sentDoc: state.doc,
      sentName: state.designName,
      isUserNamed: state.isUserNamed,
      expectedUpdatedAt: state.designUpdatedAt,
      immediate: true,
      networkStarted: false,
      epoch: epochFor(state.designId, state.designSession),
    });
  };

  const putDoc = async (request: SaveRequest & { designId: string }) => {
    if (isStaleWrite(request)) throw new StaleWriteError();
    const { designId, sentDoc, sentName, immediate } = request;
    const failed = retryStateFor(request).lastFailed;
    let preview: PreviewUpload = request.preview ?? {};
    if (!request.preview && sentDoc.mode !== 'video' && lastPersistedDocs.get(designId) !== sentDoc) {
      if (failed && failed.doc === sentDoc) {
        preview = failed.preview;
      } else {
        preview = await previewResultFor(sentDoc, immediate);
        const current = store.getState();
        if (current.designSession === request.session && current.designId === designId && current.doc !== sentDoc) {
          if (preview.previewFileId) {
            previewTasks.delete(sentDoc);
            fetchFn(`/files/${preview.previewFileId}/trash`, { method: 'POST' }).catch(() => {});
          }
          preview = {};
        }
      }
    }
    // The preview upload is the long pole: a restore can land while this write
    // waited on it. Drop it unsent rather than overwriting the restored doc.
    if (isStaleWrite(request)) {
      if (preview.previewFileId) {
        previewTasks.delete(sentDoc);
        fetchFn(`/files/${preview.previewFileId}/trash`, { method: 'POST' }).catch(() => {});
      }
      throw new StaleWriteError();
    }
    // A restore, folder move, or a save that settled while this request was
    // queued can leave the store newer than this request's snapshot (and vice
    // versa). Send the newest revision any of those paths observed.
    const expectedUpdatedAt = newestRevision(
      savedRevisions.get(revisionKey(request)),
      isCurrentDesign(request) ? store.getState().designUpdatedAt : null,
      request.expectedUpdatedAt
    );
    const body = JSON.stringify({
      name: sentName,
      doc: sentDoc,
      isUserNamed: request.isUserNamed,
      ...(expectedUpdatedAt ? { updatedAt: expectedUpdatedAt } : {}),
      ...preview,
    });
    let res: Response;
    try {
      request.networkStarted = true;
      res = await fetchWithTimeout(`/media/designs/${designId}`, {
        method: 'PUT',
        body,
      });
    } catch (err) {
      retryStateFor(request).lastFailed = { doc: sentDoc, name: sentName, preview };
      throw err;
    }
    if (res.status === 409) throw new DesignSaveConflict(preview);
    if (!res.ok) {
      retryStateFor(request).lastFailed = { doc: sentDoc, name: sentName, preview };
      throw await autosaveError(res, 'Autosave PUT failed');
    }
    const data = await res.json();
    if (typeof data.updatedAt === 'string') {
      setBounded(savedRevisions, revisionKey(request), data.updatedAt);
    }
    return {
      doc: data.doc as DesignerDoc | undefined,
      updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : undefined,
    };
  };

  const persistPut = async (
    request: SaveRequest & { designId: string }
  ): Promise<SaveResult> => {
    const { designId, sentDoc, sentName } = request;
    const sequence = ++writeSequence;
    setBounded(latestWriteStarted, designId, sequence);
    beginSaving();
    try {
      let persistedDoc: DesignerDoc | undefined;
      let updatedAt: string | undefined;
      try {
        ({ doc: persistedDoc, updatedAt } = await putDoc(request));
      } catch (err) {
        if (err instanceof StaleWriteError) return 'skipped';
        throw err;
      }
      const newerSuccess = latestSuccessfulWrites.get(designId);
      const repair = newerSuccess && newerSuccess.sequence > sequence &&
        latestWriteStarted.get(designId) === newerSuccess.sequence
        ? newerSuccess.request
        : null;
      if (!repair) setBounded(latestSuccessfulWrites, designId, { sequence, request });
      const s = store.getState();
      const canAdopt = s.designSession === request.session && s.designId === designId &&
        s.doc === sentDoc && s.designName === sentName;
      let retainedDoc = persistedDoc ?? sentDoc;
      if (canAdopt) {
        if (persistedDoc) s.adoptPersistedDoc(sentDoc, persistedDoc);
        retainedDoc = store.getState().doc;
        store.getState().markSaved(updatedAt);
        if (activeWrites > 1) store.getState().setSaving(true);
      }
      if (!repair) {
        setBounded(lastPersistedDocs, designId, retainedDoc);
        retainPreview(sentDoc, retainedDoc);
      }
      notePersisted(request);
      if (repair) await persistPut(repair);
      return 'persisted';
    } finally {
      endSaving();
    }
  };

  const resolveSaveConflict = async (
    request: SaveRequest & { designId: string },
    preview: PreviewUpload = {}
  ): Promise<SaveResult> => {
    clearRetry(request);
    // A reload/reset bumped the design session while this write was queued.
    // Its revision is already stale, so it must not land, and the user must
    // not be asked about a design they already replaced.
    if (!isCurrentDesign(request)) {
      trashPreview(preview);
      return 'skipped';
    }

    const retryWithRevision = (updatedAt: string) => {
      setBounded(savedRevisions, revisionKey(request), updatedAt);
      return persist({
        ...request,
        expectedUpdatedAt: updatedAt,
        networkStarted: false,
        preview,
      });
    };

    // Peers in a shared Yjs room all send a revision, but a peer's save is
    // already in every local doc. Retrying silently keeps them from seeing a
    // conflict dialog for their own shared edits.
    if (isCollabEnabled()) {
      try {
        const response = await fetchFn(`/media/designs/${request.designId}`);
        if (!response.ok) throw await autosaveError(response, 'Design conflict reload failed');
        const latest = await response.json() as DesignConflictVersion;
        if (typeof latest.updatedAt !== 'string') {
          throw new Error('Design conflict response is incomplete');
        }
        return retryWithRevision(latest.updatedAt);
      } catch {
        if (isCurrentDesign(request)) store.getState().setSaveFailed(true);
        return 'failed';
      }
    }

    if (!resolveConflict) {
      if (isCurrentDesign(request)) store.getState().setSaveFailed(true);
      return 'failed';
    }
    try {
      const response = await fetchFn(`/media/designs/${request.designId}`);
      if (!response.ok) throw await autosaveError(response, 'Design conflict reload failed');
      const latest = await response.json() as DesignConflictVersion;
      if (typeof latest.updatedAt !== 'string' || !latest.doc) {
        throw new Error('Design conflict response is incomplete');
      }
      const resolution = await resolveConflict(latest);
      const choice = typeof resolution === 'string' ? resolution : resolution.choice;
      if (choice === 'reload') {
        // The rejecting PUT already uploaded a preview for a document the
        // user just discarded; trash it rather than orphaning the File row.
        trashPreview(preview);
        if (!isCurrentDesign(request)) return 'skipped';
        store.getState().loadDesign(latest.doc, latest.id, latest.name, null, latest.batch, {
          folder: latest.folder,
          updatedAt: latest.updatedAt,
          isUserNamed: latest.isUserNamed,
        });
        return 'persisted';
      }

      const versionName = typeof resolution === 'string'
        ? 'Before conflict save'
        : resolution.versionName || 'Before conflict save';
      const versionResponse = await fetchFn(`/media/designs/${request.designId}/versions`, {
        method: 'POST',
        body: JSON.stringify({ name: versionName }),
      });
      if (!versionResponse.ok) {
        throw await autosaveError(versionResponse, 'Design conflict snapshot failed');
      }
      return retryWithRevision(latest.updatedAt);
    } catch {
      if (isCurrentDesign(request)) store.getState().setSaveFailed(true);
      return 'failed';
    }
  };

  const persist = async (request: SaveRequest): Promise<SaveResult> => {
    if (isStaleWrite(request)) return 'skipped';
    const state = store.getState();
    const retryState = retryStateFor(request);
    if (request.immediate) resumeImmediate(request);
    else if (retryState.pausedOn?.designId === request.designId && retryState.pausedOn.session === request.session) {
      if (retryState.pausedOn.sentDoc === request.sentDoc && retryState.pausedOn.sentName === request.sentName) {
        return 'skipped';
      }
      retryState.pausedOn = null;
      retryState.consecutiveFailures = 0;
      retryState.attempt = 0;
      if (isCurrentDesign(request)) state.setSaveRetryPaused(false);
    }
    if (request.designId && state.designSession === request.session && state.designId === request.designId) {
      if (!state.isDirty || state.doc !== request.sentDoc || state.designName !== request.sentName) {
        return 'skipped';
      }
    } else if (!request.designId && state.designId === null && state.designSession === request.session && state.doc === request.sentDoc && !state.isDirty) {
      return 'skipped';
    }
    if (!request.designId && state.designId && state.doc !== request.sentDoc) {
      return 'skipped';
    }
    if (!request.designId && isBlankDoc(request.sentDoc) && !request.immediate) {
      clearRetry(request);
      if (isCurrentDesign(request)) {
        state.setSaveFailed(false);
        state.setSaveRetryPaused(false);
      }
      return 'skipped';
    }
    try {
      const created = createdDesignIds.get(request.sentDoc);
      const designId = request.designId ??
        (created?.session === request.session ? created.id : null) ??
        (state.designSession === request.session && state.doc === request.sentDoc ? state.designId : null);
      if (designId) return await persistPut(Object.assign(request, { designId }));
      const createdId = await ensureCreatedFor(request);
      const after = store.getState();
      if (after.designSession === request.session && after.designId === createdId && after.isDirty) {
        createdDesignIds.set(after.doc, { id: createdId, session: request.session });
        return await persistPut({
          ...request,
          designId: createdId,
          sentDoc: after.doc,
          sentName: after.designName,
          networkStarted: false,
        });
      }
      return 'persisted';
    } catch (error) {
      if (error instanceof DesignSaveConflict && request.designId) {
        return resolveSaveConflict({ ...request, designId: request.designId }, error.preview);
      }
      if (isCurrentDesign(request)) store.getState().setSaveFailed(true);
      return 'failed';
    }
  };

  const requestFor = (sentDoc: DesignerDoc, immediate: boolean): SaveRequest => {
    const state = store.getState();
    return {
      designId: state.designId,
      session: state.designSession,
      sentDoc,
      sentName: state.designName,
      isUserNamed: state.isUserNamed,
      expectedUpdatedAt: state.designUpdatedAt,
      immediate,
      networkStarted: false,
      epoch: epochFor(state.designId, state.designSession),
    };
  };

  const save = (sentDoc: DesignerDoc) => {
    if (store.getState().gestureDepth > 0) return;
    void enqueueSave(requestFor(sentDoc, false));
  };

  const saveNow = async (sentDoc: DesignerDoc): Promise<SaveResult> => {
    const request = requestFor(sentDoc, true);
    const queue = queueFor(request);
    const pending = queue.pending.get(sentDoc) ?? [];
    const existing = pending.find((entry) => entry.name === request.sentName);
    if (existing) {
      previewTasks.get(sentDoc)?.start();
      return existing.promise;
    }
    const result = await persist(request);
    if (result === 'failed') scheduleRetry(request);
    return result;
  };

  const invalidatePendingWrites = (designId?: string) => {
    const state = store.getState();
    const key = designId ?? state.designId ?? `new:${state.designSession}`;
    writeEpochs.set(key, (writeEpochs.get(key) ?? 0) + 1);
  };

  const persistRestored = (sentDoc: DesignerDoc): Promise<SaveResult> =>
    enqueueSave(requestFor(sentDoc, true), true);

  return {
    save,
    saveNow,
    ensureCreated,
    createInFlight: () => {
      const state = store.getState();
      const queue = state.designId ? designQueues.get(state.designId) : activeNewQueue;
      return queue?.createPromise ?? null;
    },
    invalidatePendingWrites,
    persistRestored,
  };
};
