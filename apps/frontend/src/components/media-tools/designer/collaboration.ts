import { useCallback, useEffect, useRef } from 'react';
import * as Y from 'yjs';
import {
  pageChildren,
  withPageChildren,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { structurallyEqual } from '@postmill-ai/nestjs-libraries/media/designer-doc/output-freeze';
import type {
  createDesignerStore,
  DesignerAttribution,
  DesignerDoc,
  DesignerElement,
  VideoClip,
  VideoOutput,
  VideoTrack,
} from './designer.store';
import { subscribeToBaseDocument } from './collaboration-doc';

export interface TimelineAwareness {
  type: 'timeline';
  playheadMs: number;
  selectedClipId: string | null;
  clientId: string;
}

export interface ImageAwareness {
  type: 'image';
  clientId: string;
  outputIndex: number;
  mouseX: number;
  mouseY: number;
  selectedIds: string[];
}

export type CollaborationUnavailableReason = 'refused' | 'too_large';

interface UseCollaborationOptions {
  designId: string | null;
  enabled: boolean;
  onRemoteDoc: (doc: DesignerDoc) => void;
  onConnectedChange?: (count: number) => void;
  onUnavailableChange?: (reason: CollaborationUnavailableReason | null) => void;
  onPeerTimeline?: (awareness: TimelineAwareness[]) => void;
  onPeerImage?: (awareness: ImageAwareness[]) => void;
}

export const DOC_SCALAR_KEYS: (keyof DesignerDoc)[] = ['brandProfileId'];
export const DOC_JSON_KEYS: (keyof DesignerDoc)[] = ['characterReferences', 'symbols'];

const Y_DOC = 'doc';
const Y_AWARENESS = 'awareness';
const Y_MODE = 'mode';
const Y_VERSION = 'version';
const Y_ATTRIBUTION = 'attribution';
const Y_DATA = 'data';
const Y_OUTPUTS = 'outputs';
const PERMANENT_REFUSAL_CLOSE_CODES = new Set([
  1009, // message too big (oversized frame or pre-auth buffer)
  4001, // authentication required
  4002, // invalid token
  4003, // forbidden: origin, design access, or deleted design
  4004, // room full
  4005, // organization full
]);
const RECONNECT_INITIAL_DELAY_MS = 2000;
const RECONNECT_MAX_DELAY_MS = 30_000;

let clientCounter = 0;

export function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

export function deepEqual(a: unknown, b: unknown): boolean {
  return structurallyEqual(a, b);
}

const GESTURE_GEOMETRY_KEYS = ['x', 'y', 'width', 'height', 'rotation', 'fontSize'] as const;

const preserveGestureGeometry = <T extends DesignerElement | VideoClip>(local: T, remote: T): T => {
  const next = { ...remote } as any;
  for (const key of GESTURE_GEOMETRY_KEYS) {
    if (local[key] !== undefined || remote[key] !== undefined) next[key] = local[key];
  }
  if ('keyframes' in local) next.keyframes = local.keyframes;
  else if ('keyframes' in remote) next.keyframes = undefined;
  if ('motionPath' in local) next.motionPath = (local as VideoClip).motionPath;
  else if ('motionPath' in remote) next.motionPath = undefined;
  return next as T;
};

export const mergeRemoteDocForGesture = (
  localDoc: DesignerDoc,
  remoteDoc: DesignerDoc,
  selection: {
    currentOutput: number;
    currentPage: number;
    selectedIds: string[];
    selectedClips: { trackId: string; clipId: string }[];
  }
): DesignerDoc => {
  if (localDoc.mode !== remoteDoc.mode) return remoteDoc;
  const localOutput = localDoc.outputs[selection.currentOutput];
  if (!localOutput) return remoteDoc;
  let changed = false;
  const outputs = remoteDoc.outputs.map((output, index) => {
    if (index !== selection.currentOutput) return output;
    if (localDoc.mode === 'image' && 'children' in localOutput && 'children' in output) {
      const localChildren = pageChildren(localOutput, selection.currentPage);
      const selected = new Set(selection.selectedIds);
      const children = pageChildren(output, selection.currentPage).map((remoteElement) => {
        if (!selected.has(remoteElement.id)) return remoteElement;
        const localElement = localChildren.find((element) => element.id === remoteElement.id);
        if (!localElement) return remoteElement;
        changed = true;
        return preserveGestureGeometry(localElement, remoteElement);
      });
      return changed ? withPageChildren(output, selection.currentPage, children) : output;
    }
    if (localDoc.mode === 'video' && 'tracks' in localOutput && 'tracks' in output) {
      const selected = new Set(
        selection.selectedClips.map((ref) => `${ref.trackId}:${ref.clipId}`)
      );
      const tracks = output.tracks.map((remoteTrack) => {
        const localTrack = localOutput.tracks.find((track) => track.id === remoteTrack.id);
        const clips = remoteTrack.clips.map((remoteClip) => {
          if (!selected.has(`${remoteTrack.id}:${remoteClip.id}`)) return remoteClip;
          const localClip = localTrack?.clips.find((clip) => clip.id === remoteClip.id);
          if (!localClip) return remoteClip;
          changed = true;
          return preserveGestureGeometry(localClip, remoteClip);
        });
        return { ...remoteTrack, clips };
      });
      return { ...output, tracks };
    }
    return output;
  });
  return changed ? { ...remoteDoc, outputs } : remoteDoc;
};

type DesignerStoreApi = ReturnType<typeof createDesignerStore>;

/**
 * A generated clip records the media job that produced it (`VideoClip.jobId`).
 * Two sessions on the same design can both land the same completed job — the
 * originator's live poll and a collaborator's remount re-attach — and their
 * Yjs updates then merge into a document carrying both clips. Collapse them
 * per output, keeping the first occurrence in document order: that order is the
 * same on every peer, so all peers converge on the same surviving clip.
 */
export const dedupeClipsByJobId = (doc: DesignerDoc): DesignerDoc => {
  if (doc.mode !== 'video') return doc;
  let changed = false;
  const outputs = (doc.outputs as VideoOutput[]).map((output) => {
    const seenJobs = new Set<string>();
    let outputChanged = false;
    const tracks = output.tracks.map((track) => {
      const clips = track.clips.filter((clip) => {
        if (!clip.jobId) return true;
        if (seenJobs.has(clip.jobId)) return false;
        seenJobs.add(clip.jobId);
        return true;
      });
      if (clips.length === track.clips.length) return track;
      outputChanged = true;
      return { ...track, clips };
    });
    if (!outputChanged) return output;
    changed = true;
    return { ...output, tracks };
  });
  return changed ? { ...doc, outputs } : doc;
};

export const applyRemoteDoc = (store: DesignerStoreApi, remoteDoc: DesignerDoc) => {
  const state = store.getState();
  const next = state.gestureDepth > 0
    ? mergeRemoteDocForGesture(state.doc, remoteDoc, state)
    : remoteDoc;
  state.replaceDocTrusted(dedupeClipsByJobId(next));
};

export const createCollaborationSubscription = (
  store: DesignerStoreApi,
  sendUpdate: (doc: DesignerDoc) => void
): (() => void) => subscribeToBaseDocument(store, sendUpdate);

function setIfChanged(m: Y.Map<any>, key: string, value: any) {
  if (m.get(key) !== value) {
    m.set(key, value);
  }
}

function deleteIfPresent(m: Y.Map<any>, key: string) {
  if (m.has(key)) {
    m.delete(key);
  }
}

function syncArrayById<T extends { id: string }>(
  yArr: Y.Array<Y.Map<any>>,
  items: T[],
  create: (item: T) => Y.Map<any>,
  sync: (m: Y.Map<any>, item: T, lastItem?: T) => void,
  lastItems?: T[]
): void {
  const lastMap = new Map<string, T>();
  if (lastItems) {
    for (const item of lastItems) {
      lastMap.set(item.id, item);
    }
  }

  const current = yArr.toArray();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const existingAtIdx = current[i];
    if (existingAtIdx && existingAtIdx.get('id') === item.id) {
      sync(existingAtIdx, item, lastMap.get(item.id));
      continue;
    }

    const foundIndex = current.findIndex(
      (m, idx) => idx >= i && m.get('id') === item.id
    );
    if (foundIndex >= 0) {
      const m = current[foundIndex];
      yArr.delete(foundIndex);
      yArr.insert(i, [m]);
      current.splice(foundIndex, 1);
      current.splice(i, 0, m);
      sync(m, item, lastMap.get(item.id));
    } else {
      const m = create(item);
      yArr.insert(i, [m]);
      sync(m, item, lastMap.get(item.id));
      current.splice(i, 0, m);
    }
  }

  while (current.length > items.length) {
    yArr.delete(current.length - 1);
    current.pop();
  }
}

function createOutputMap(): Y.Map<any> {
  return new Y.Map<any>();
}

export const OUTPUT_JSON_KEYS: (keyof VideoOutput)[] = ['markers', 'bg'];

function syncOutputMap(
  m: Y.Map<any>,
  output: VideoOutput,
  lastOutput?: VideoOutput
): void {
  setIfChanged(m, 'id', output.id);
  setIfChanged(m, 'formatId', output.formatId);
  setIfChanged(m, 'name', output.name);
  setIfChanged(m, 'width', output.width);
  setIfChanged(m, 'height', output.height);
  setIfChanged(m, 'fps', output.fps);
  setIfChanged(m, 'durationMs', output.durationMs);
  if (output.frozen !== undefined) {
    setIfChanged(m, 'frozen', output.frozen);
  } else {
    deleteIfPresent(m, 'frozen');
  }

  for (const key of OUTPUT_JSON_KEYS) {
    if (output[key]) {
      setIfChanged(m, key, JSON.stringify(output[key]));
    } else {
      deleteIfPresent(m, key);
    }
  }

  let yTracks = m.get('tracks') as Y.Array<Y.Map<any>> | undefined;
  if (!yTracks) {
    yTracks = new Y.Array<Y.Map<any>>();
    m.set('tracks', yTracks);
  }
  syncArrayById(
    yTracks,
    output.tracks,
    createTrackMap,
    syncTrackMap,
    lastOutput?.tracks
  );
}

function createTrackMap(): Y.Map<any> {
  return new Y.Map<any>();
}

// Optional track fields — scalars, so they ride the track Y map directly.
export const TRACK_SCALAR_KEYS: (keyof VideoTrack)[] = [
  'gain',
  'autoDuck',
  'name',
  'muted',
  'locked',
  'hidden',
];

function syncTrackMap(
  m: Y.Map<any>,
  track: VideoTrack,
  lastTrack?: VideoTrack
): void {
  setIfChanged(m, 'id', track.id);
  setIfChanged(m, 'type', track.type);

  for (const key of TRACK_SCALAR_KEYS) {
    const val = track[key];
    if (val !== undefined) {
      setIfChanged(m, key, val);
    } else {
      deleteIfPresent(m, key);
    }
  }

  let yClips = m.get('clips') as Y.Array<Y.Map<any>> | undefined;
  if (!yClips) {
    yClips = new Y.Array<Y.Map<any>>();
    m.set('clips', yClips);
  }
  syncArrayById(yClips, track.clips, createClipMap, syncClipMap, lastTrack?.clips);
}

const CLIP_SCALAR_KEYS: (keyof VideoClip)[] = [
  'startMs',
  'endMs',
  'trimInMs',
  'trimOutMs',
  // Cross-variant link key — a collab peer whose doc lost originIds would stop
  // receiving linked clip updates from the other video outputs.
  'originId',
  'src',
  'fileId',
  // Generated-artifact provenance — must survive the Yjs round-trip or peers
  // cannot dedupe a job's clip.
  'jobId',
  'x',
  'y',
  'width',
  'height',
  'rotation',
  'opacity',
  'text',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'textOrientation',
  'align',
  'shape',
  'sides',
  'innerRatio',
  'fill',
  'stroke',
  'strokeWidth',
  'borderRadius',
  'fitMode',
  'blendMode',
  'groupId',
  'maskEnabled',
  'maskFileId',
  'maskSrc',
  'mediaType',
  'originalFileId',
  'originalSrc',
  'volume',
  'fadeInMs',
  'fadeOutMs',
  // Clip-local elapsed caption time for a split/Freeze Frame continuation.
  'wordsOffsetMs',
  'naturalWidth',
  'naturalHeight',
  'speed',
  'reverse',
  'freezeAtMs',
  'filters',
];

// Structured clip fields travel as JSON so nested objects stay out of Yjs's
// deep type system. Write (`syncClipMap`) and read (`yToVideoClip`) both
// iterate this one list, so a field cannot be synced in one direction only.
const CLIP_JSON_KEYS: (keyof VideoClip)[] = [
  'fillGradient',
  'textStroke',
  'motionPath',
  'textReveal',
  'captionStyle',
  'beats',
  'motionBlur',
  'qr',
  'smartFilters',
  'textExtrusion',
  'voiceover',
  'crop',
  'focalPoint',
];

function createClipMap(): Y.Map<any> {
  return new Y.Map<any>();
}

function syncClipMap(
  m: Y.Map<any>,
  clip: VideoClip,
  lastClip?: VideoClip
): void {
  setIfChanged(m, 'id', clip.id);

  for (const key of CLIP_SCALAR_KEYS) {
    const val = clip[key];
    if (val !== undefined) {
      // `filters` (a string array) and a tuple `borderRadius` must compare by
      // value: an identity check rewrites them on every resync, and Yjs then
      // keeps the higher client id's copy, clobbering a concurrent peer edit.
      if (!deepEqual(m.get(key), val)) {
        m.set(key, val);
      }
    } else if (m.has(key)) {
      m.delete(key);
    }
  }

  if (clip.transitionIn) {
    const serialized = JSON.stringify(clip.transitionIn);
    setIfChanged(m, 'transitionIn', serialized);
  } else {
    deleteIfPresent(m, 'transitionIn');
  }

  if (clip.transitionOut) {
    const serialized = JSON.stringify(clip.transitionOut);
    setIfChanged(m, 'transitionOut', serialized);
  } else {
    deleteIfPresent(m, 'transitionOut');
  }

  for (const key of CLIP_JSON_KEYS) {
    if (clip[key]) {
      setIfChanged(m, key, JSON.stringify(clip[key]));
    } else {
      deleteIfPresent(m, key);
    }
  }

  if (clip.frames) {
    setIfChanged(m, 'frames', JSON.stringify(clip.frames));
  } else {
    deleteIfPresent(m, 'frames');
  }

  // A speed curve is a small point list — JSON like frames/words.
  if (clip.speedCurve) {
    setIfChanged(m, 'speedCurve', JSON.stringify(clip.speedCurve));
  } else {
    deleteIfPresent(m, 'speedCurve');
  }

  if (clip.words) {
    setIfChanged(m, 'words', JSON.stringify(clip.words));
  } else {
    deleteIfPresent(m, 'words');
  }

  let yKeyframes = m.get('keyframes') as Y.Array<Y.Map<any>> | undefined;
  if (!yKeyframes) {
    yKeyframes = new Y.Array<Y.Map<any>>();
    m.set('keyframes', yKeyframes);
  }
  syncKeyframes(yKeyframes, clip.keyframes ?? []);
}

function createKeyframeMap(kf: VideoClip['keyframes'][number]): Y.Map<any> {
  const m = new Y.Map<any>();
  m.set('tMs', kf.tMs);
  m.set('ease', kf.ease ?? 'linear');
  m.set('props', JSON.stringify(kf.props));
  if (kf.animationPreset) {
    m.set('animationPreset', JSON.stringify(kf.animationPreset));
  }
  return m;
}

function syncKeyframeMap(
  m: Y.Map<any>,
  kf: VideoClip['keyframes'][number]
): void {
  setIfChanged(m, 'tMs', kf.tMs);
  setIfChanged(m, 'ease', kf.ease ?? 'linear');
  const propsStr = JSON.stringify(kf.props);
  setIfChanged(m, 'props', propsStr);
  if (kf.animationPreset) {
    setIfChanged(m, 'animationPreset', JSON.stringify(kf.animationPreset));
  } else {
    deleteIfPresent(m, 'animationPreset');
  }
}

function syncKeyframes(
  yArr: Y.Array<Y.Map<any>>,
  keyframes: NonNullable<VideoClip['keyframes']>
): void {
  const current = yArr.toArray();
  for (let i = 0; i < keyframes.length; i++) {
    if (i < current.length) {
      syncKeyframeMap(current[i], keyframes[i]);
    } else {
      yArr.push([createKeyframeMap(keyframes[i])]);
    }
  }
  while (yArr.length > keyframes.length) {
    yArr.delete(yArr.length - 1);
  }
}

export function syncVideoDocToY(
  docMap: Y.Map<any>,
  doc: DesignerDoc,
  lastDoc: DesignerDoc | null
): void {
  const lastOutputs =
    lastDoc?.mode === 'video' ? (lastDoc.outputs as VideoOutput[]) : undefined;

  docMap.set(Y_MODE, doc.mode);
  docMap.set(Y_VERSION, doc.version);
  docMap.set(
    Y_ATTRIBUTION,
    doc.attribution ? JSON.stringify(doc.attribution) : null
  );

  // Brand Kit resolution distinguishes "absent" (legacy default) from an
  // explicit null (General Mode), so null is a real value here.
  for (const key of DOC_SCALAR_KEYS) {
    if (doc[key] !== undefined) {
      setIfChanged(docMap, key, doc[key]);
    } else {
      deleteIfPresent(docMap, key);
    }
  }

  for (const key of DOC_JSON_KEYS) {
    if (doc[key]) {
      setIfChanged(docMap, key, JSON.stringify(doc[key]));
    } else {
      deleteIfPresent(docMap, key);
    }
  }

  if (docMap.has(Y_DATA)) {
    docMap.delete(Y_DATA);
  }

  let yOutputs = docMap.get(Y_OUTPUTS) as Y.Array<Y.Map<any>> | undefined;
  if (!yOutputs) {
    yOutputs = new Y.Array<Y.Map<any>>();
    docMap.set(Y_OUTPUTS, yOutputs);
  }

  syncArrayById(
    yOutputs,
    doc.outputs as VideoOutput[],
    createOutputMap,
    syncOutputMap,
    lastOutputs
  );
}

function yToVideoOutput(m: Y.Map<any>): VideoOutput {
  const yTracks = m.get('tracks') as Y.Array<Y.Map<any>> | undefined;
  const output: VideoOutput = {
    id: m.get('id'),
    formatId: m.get('formatId'),
    name: m.get('name'),
    width: m.get('width'),
    height: m.get('height'),
    fps: m.get('fps'),
    durationMs: m.get('durationMs'),
    frozen: m.get('frozen'),
    tracks: (yTracks?.toArray() ?? []).map(yToVideoTrack),
  };
  for (const key of OUTPUT_JSON_KEYS) {
    if (m.has(key)) {
      try {
        (output as any)[key] = JSON.parse(m.get(key));
      } catch {}
    }
  }
  return output;
}

function yToVideoTrack(m: Y.Map<any>): VideoTrack {
  const yClips = m.get('clips') as Y.Array<Y.Map<any>> | undefined;
  const track: VideoTrack = {
    id: m.get('id'),
    type: m.get('type'),
    clips: (yClips?.toArray() ?? []).map(yToVideoClip),
  };
  for (const key of TRACK_SCALAR_KEYS) {
    if (m.has(key)) {
      (track as any)[key] = m.get(key);
    }
  }
  return track;
}

function yToVideoClip(m: Y.Map<any>): VideoClip {
  const clip: VideoClip = {
    id: m.get('id'),
    startMs: m.get('startMs'),
    endMs: m.get('endMs'),
  };

  for (const key of CLIP_SCALAR_KEYS) {
    if (key === 'id' || key === 'startMs' || key === 'endMs') continue;
    if (m.has(key)) {
      (clip as any)[key] = m.get(key);
    }
  }

  if (m.has('transitionIn')) {
    clip.transitionIn = JSON.parse(m.get('transitionIn'));
  }
  if (m.has('transitionOut')) {
    clip.transitionOut = JSON.parse(m.get('transitionOut'));
  }

  for (const key of CLIP_JSON_KEYS) {
    if (m.has(key)) {
      try {
        (clip as any)[key] = JSON.parse(m.get(key));
      } catch {}
    }
  }

  if (m.has('frames')) {
    try {
      clip.frames = JSON.parse(m.get('frames'));
    } catch {}
  }

  if (m.has('speedCurve')) {
    try {
      clip.speedCurve = JSON.parse(m.get('speedCurve'));
    } catch {}
  }

  if (m.has('words')) {
    try {
      clip.words = JSON.parse(m.get('words'));
    } catch {}
  }

  const yKeyframes = m.get('keyframes') as Y.Array<Y.Map<any>> | undefined;
  if (yKeyframes && yKeyframes.length > 0) {
    clip.keyframes = yKeyframes.toArray().map(yToKeyframe);
  }

  return clip;
}

function yToKeyframe(m: Y.Map<any>): VideoClip['keyframes'][number] {
  const keyframe: VideoClip['keyframes'][number] = {
    tMs: m.get('tMs'),
    ease: m.get('ease'),
    props: JSON.parse(m.get('props')),
  };
  if (m.has('animationPreset')) {
    try {
      keyframe.animationPreset = JSON.parse(m.get('animationPreset'));
    } catch {}
  }
  return keyframe;
}

export function rebuildDocFromY(docMap: Y.Map<any>): DesignerDoc | null {
  const mode = docMap.get(Y_MODE);
  if (mode === 'video') {
    const yOutputs = docMap.get(Y_OUTPUTS) as Y.Array<Y.Map<any>> | undefined;
    if (!yOutputs) return null;

    let attribution: DesignerAttribution | undefined;
    const attrRaw = docMap.get(Y_ATTRIBUTION);
    if (attrRaw) {
      try {
        attribution = JSON.parse(attrRaw);
      } catch {
        // ignore
      }
    }

    const rebuilt: DesignerDoc = {
      version: docMap.get(Y_VERSION) ?? 2,
      mode: 'video',
      outputs: yOutputs.toArray().map(yToVideoOutput),
      attribution,
    };

    for (const key of DOC_SCALAR_KEYS) {
      if (docMap.has(key)) {
        (rebuilt as any)[key] = docMap.get(key);
      }
    }

    for (const key of DOC_JSON_KEYS) {
      if (docMap.has(key)) {
        try {
          (rebuilt as any)[key] = JSON.parse(docMap.get(key));
        } catch {}
      }
    }

    return rebuilt;
  }

  // Image mode: legacy whole-doc JSON string preserved for back-compat.
  const raw = docMap.get(Y_DATA);
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return null;
}

export function useCollaboration({
  designId,
  enabled,
  onRemoteDoc,
  onConnectedChange,
  onUnavailableChange,
  onPeerTimeline,
  onPeerImage,
}: UseCollaborationOptions) {
  const ydocRef = useRef<Y.Doc | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const clientIdRef = useRef<string>(
    `client-${Date.now()}-${++clientCounter}`
  );
  const awarenessMapRef = useRef<Map<string, TimelineAwareness | ImageAwareness>>(
    new Map()
  );
  const mountedRef = useRef(true);
  const lastSentDocRef = useRef<DesignerDoc | null>(null);
  const lastRebuiltDocRef = useRef<DesignerDoc | null>(null);
  const wsConnectedRef = useRef(false);

  // 4.4: peer awareness is stamped with `ts`; entries not refreshed within this
  // window are treated as ghost peers from an ungraceful disconnect and pruned.
  const AWARENESS_STALE_MS = 30_000;

  useEffect(() => {
    // Only the effect that actually owns a connection may set `mountedRef`.
    // Setting it before the early return let an old socket's asynchronous
    // `onclose` (which fires after the next effect ran) see `mountedRef` true
    // and reconnect with a stale closure after Stop Sharing / a design switch.
    if (!enabled || !designId) {
      mountedRef.current = false;
      return;
    }
    mountedRef.current = true;
    onUnavailableChange?.(null);

    const roomName = `design_${designId}`;
    const ydoc = new Y.Doc();
    ydocRef.current = ydoc;

    const docMap = ydoc.getMap(Y_DOC);
    const awarenessMap = ydoc.getMap(Y_AWARENESS);

    // 4.4: single origin-tagged update observer.
    // - local edits: broadcast ONLY the incremental delta (not the whole doc)
    //   to the room, matching the Yjs idiom and keeping payloads O(change).
    // - remote edits (applied via ws.onmessage with no origin): rebuild the doc.
    const handleYUpdate = (update: Uint8Array, origin: any) => {
      if (origin === 'local') {
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(update);
        }
        return;
      }
      if (!mountedRef.current) return;

      const rebuilt = rebuildDocFromY(docMap);
      if (!rebuilt) return;
      if (deepEqual(lastRebuiltDocRef.current, rebuilt)) return;

      lastRebuiltDocRef.current = deepClone(rebuilt);
      lastSentDocRef.current = deepClone(rebuilt);
      onRemoteDoc(rebuilt);
    };

    ydoc.on('update', handleYUpdate);

    // 4.4: recompute the REAL connected count = self (when the socket is up) +
    // distinct non-stale peer awareness entries, and hand fresh peer awareness
    // to the callbacks (pruning ghost peers).
    const recompute = () => {
      const now = Date.now();
      const timelinePeers: TimelineAwareness[] = [];
      const imagePeers: ImageAwareness[] = [];
      const stale: string[] = [];
      const peerIds = new Set<string>();
      awarenessMap.forEach((val, key) => {
        if (key === clientIdRef.current || typeof val !== 'string') return;
        try {
          const parsed = JSON.parse(val);
          if (typeof parsed.ts === 'number' && now - parsed.ts > AWARENESS_STALE_MS) {
            stale.push(key);
            return;
          }
          peerIds.add(key);
          if (parsed.type === 'timeline') {
            timelinePeers.push(parsed);
          } else if (parsed.type === 'image') {
            imagePeers.push(parsed);
          }
        } catch {
          // ignore malformed awareness
        }
      });

      if (stale.length) {
        ydoc.transact(() => {
          for (const key of stale) awarenessMap.delete(key);
        }, 'local');
      }

      onPeerTimeline?.(timelinePeers);
      onPeerImage?.(imagePeers);
      onConnectedChange?.((wsConnectedRef.current ? 1 : 0) + peerIds.size);
    };

    awarenessMap.observe(recompute);

    // 4.4: dev routing — the collaboration gateway lives on the BACKEND HTTP
    // server, not the Next dev port. Point at NEXT_PUBLIC_BACKEND_URL's origin
    // and path when set, else same-origin /collaboration.
    const backendBase = process.env.NEXT_PUBLIC_BACKEND_URL;
    let wsHost = location.host;
    let wsSecure = location.protocol === 'https:';
    let wsPath = '/collaboration';
    if (backendBase) {
      try {
        const u = new URL(backendBase);
        wsHost = u.host;
        wsSecure = u.protocol === 'https:';
        wsPath = `${u.pathname.replace(/\/+$/, '')}/collaboration`;
      } catch {
        // fall back to same-origin
      }
    }
    const protocol = wsSecure ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${wsHost}${wsPath}?room=${roomName}`;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempt = 0;
    // Per-connection generation. Bumped for every socket and again in cleanup,
    // so callbacks from a socket that is no longer the current one (an async
    // `onclose` after Stop Sharing, or after switching design A → B) are
    // ignored and can never touch the new design's socket/doc/room.
    let connectionGeneration = 0;

    const connect = () => {
      if (!mountedRef.current) return;

      const generation = ++connectionGeneration;
      const isCurrentConnection = () => generation === connectionGeneration;

      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        if (!isCurrentConnection()) return;
        wsConnectedRef.current = true;
        recompute();
        // Push our local Yjs state so the server/room catches up with any
        // edits made while disconnected (offline-edit merge, T-37.4). This is
        // the ONE full-state send — steady-state edits go out as deltas.
        if (ydocRef.current && ws.readyState === WebSocket.OPEN) {
          ws.send(Y.encodeStateAsUpdate(ydocRef.current));
        }
      };

      ws.onmessage = (event) => {
        if (!isCurrentConnection()) return;
        // The socket upgrades before the server authenticates it, so `onopen`
        // also fires for connections that are refused later. Reset the backoff
        // only once the server's first frame (the room state sent after the
        // join) arrives, otherwise early refusals keep retrying at 2 s.
        reconnectAttempt = 0;
        if (event.data instanceof ArrayBuffer && ydocRef.current) {
          Y.applyUpdate(ydocRef.current, new Uint8Array(event.data));
        }
      };

      ws.onerror = () => {
        if (!isCurrentConnection()) return;
        // no-op: onclose handles permanent refusals and reconnects
      };

      ws.onclose = (event) => {
        // A connection that the effect has already moved on from (or whose
        // effect was torn down) must not clear the current socket, reset
        // awareness/counts for the new room, or schedule a reconnect.
        if (!isCurrentConnection()) return;
        wsConnectedRef.current = false;
        onConnectedChange?.(0);
        awarenessMapRef.current.clear();
        if (wsRef.current === ws) wsRef.current = null;
        if (PERMANENT_REFUSAL_CLOSE_CODES.has(event.code)) {
          onUnavailableChange?.(event.code === 1009 ? 'too_large' : 'refused');
          return;
        }
        if (mountedRef.current && !reconnectTimer) {
          const delay = Math.min(
            RECONNECT_INITIAL_DELAY_MS * 2 ** reconnectAttempt,
            RECONNECT_MAX_DELAY_MS
          );
          reconnectAttempt += 1;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect();
          }, delay);
        }
      };
    };

    connect();

    return () => {
      mountedRef.current = false;
      // Invalidate the current connection before closing: the browser fires
      // `onclose` asynchronously, potentially after the next effect has already
      // opened the new design's socket.
      connectionGeneration += 1;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      // 4.4: delete our own awareness BEFORE closing so peers prune us
      // immediately (the local-origin delta rides out on the still-open socket).
      try {
        if (awarenessMap.has(clientIdRef.current)) {
          ydoc.transact(() => awarenessMap.delete(clientIdRef.current), 'local');
        }
      } catch {
        // ignore
      }
      wsConnectedRef.current = false;
      const ws = wsRef.current;
      wsRef.current = null;
      ws?.close();
      ydoc.off('update', handleYUpdate);
      ydoc.destroy();
      onConnectedChange?.(0);
      awarenessMapRef.current.clear();
      lastSentDocRef.current = null;
      lastRebuiltDocRef.current = null;
    };
  }, [
    designId,
    enabled,
    onRemoteDoc,
    onConnectedChange,
    onUnavailableChange,
    onPeerTimeline,
    onPeerImage,
  ]);

  const sendUpdate = useCallback(
    (doc: DesignerDoc) => {
      const ydoc = ydocRef.current;
      if (!ydoc) return;

      if (lastSentDocRef.current && deepEqual(lastSentDocRef.current, doc)) {
        return;
      }

      const lastDoc = lastSentDocRef.current;
      lastSentDocRef.current = deepClone(doc);

      const docMap = ydoc.getMap(Y_DOC);

      // 4.4: transact with a 'local' origin — the update observer forwards the
      // resulting incremental delta to the room (no whole-doc encode here).
      ydoc.transact(() => {
        if (doc.mode === 'video') {
          syncVideoDocToY(docMap, doc, lastDoc);
        } else {
          docMap.set(Y_MODE, doc.mode);
          docMap.set(Y_VERSION, doc.version);
          docMap.set(
            Y_ATTRIBUTION,
            doc.attribution ? JSON.stringify(doc.attribution) : null
          );
          docMap.set(Y_DATA, JSON.stringify(doc));
          if (docMap.has(Y_OUTPUTS)) {
            docMap.delete(Y_OUTPUTS);
          }
        }
      }, 'local');
    },
    []
  );

  const sendTimelineAwareness = useCallback(
    (playheadMs: number, selectedClipId: string | null) => {
      const ydoc = ydocRef.current;
      if (!ydoc) return;

      const awareness: TimelineAwareness & { ts: number } = {
        type: 'timeline',
        playheadMs,
        selectedClipId,
        clientId: clientIdRef.current,
        ts: Date.now(),
      };

      // 4.4: 'local' transact → observer broadcasts just this awareness delta.
      ydoc.transact(() => {
        const awarenessMap = ydoc.getMap(Y_AWARENESS);
        awarenessMap.set(clientIdRef.current, JSON.stringify(awareness));
      }, 'local');
    },
    []
  );

  const sendImageAwareness = useCallback(
    (
      outputIndex: number,
      mouseX: number,
      mouseY: number,
      selectedIds: string[]
    ) => {
      const ydoc = ydocRef.current;
      if (!ydoc) return;

      const awareness: ImageAwareness & { ts: number } = {
        type: 'image',
        clientId: clientIdRef.current,
        outputIndex,
        mouseX,
        mouseY,
        selectedIds,
        ts: Date.now(),
      };

      // 4.4: 'local' transact → observer broadcasts just this awareness delta.
      ydoc.transact(() => {
        const awarenessMap = ydoc.getMap(Y_AWARENESS);
        awarenessMap.set(clientIdRef.current, JSON.stringify(awareness));
      }, 'local');
    },
    []
  );

  return { sendUpdate, sendTimelineAwareness, sendImageAwareness };
}
