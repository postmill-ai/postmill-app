import { describe, it, expect, vi } from 'vitest';
import * as Y from 'yjs';
import { createDesignerStore, type DesignerDoc, type VideoClip, type VideoOutput } from './designer.store';
import {
  applyRemoteDoc,
  createCollaborationSubscription,
  deepClone,
  deepEqual,
  rebuildDocFromY,
  syncVideoDocToY,
} from './collaboration';

const Y_DOC = 'doc';

function makeVideoDoc(): DesignerDoc {
  return {
    version: 2,
    mode: 'video',
    outputs: [
      {
        id: 'out-1',
        formatId: 'ig-reel',
        name: 'IG Reel',
        width: 1080,
        height: 1920,
        fps: 30,
        durationMs: 15000,
        tracks: [
          {
            id: 'track-1',
            type: 'video' as const,
            clips: [
              {
                id: 'clip-a',
                startMs: 0,
                endMs: 5000,
                x: 0,
                y: 0,
                opacity: 1,
              },
              {
                id: 'clip-b',
                startMs: 5000,
                endMs: 10000,
                x: 100,
                y: 100,
                opacity: 0.8,
              },
            ],
          },
        ],
      },
    ],
  };
}

function sendUpdate(
  ydoc: Y.Doc,
  doc: DesignerDoc,
  lastDocRef: { current: DesignerDoc | null }
): Uint8Array {
  const docMap = ydoc.getMap(Y_DOC);
  const lastDoc = lastDocRef.current;
  lastDocRef.current = JSON.parse(JSON.stringify(doc));
  ydoc.transact(() => {
    if (doc.mode === 'video') {
      syncVideoDocToY(docMap, doc, lastDoc);
    } else {
      docMap.set('mode', doc.mode);
      docMap.set('version', doc.version);
      docMap.set('attribution', null);
      docMap.set('data', JSON.stringify(doc));
      if (docMap.has('outputs')) docMap.delete('outputs');
    }
  }, 'local');
  return Y.encodeStateAsUpdate(ydoc);
}

describe('collaboration Yjs contract', () => {
  it('merges concurrent edits to different clips without clobbering', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const lastA: { current: DesignerDoc | null } = { current: null };
    const lastB: { current: DesignerDoc | null } = { current: null };

    // Both clients start from the same document.
    const baseDoc = makeVideoDoc();
    Y.applyUpdate(docB, sendUpdate(docA, baseDoc, lastA));

    // Client A changes clip-a opacity.
    const aDoc = makeVideoDoc();
    (aDoc.outputs[0] as VideoOutput).tracks[0].clips[0].opacity = 0.5;
    const updateA = sendUpdate(docA, aDoc, lastA);

    // Client B changes clip-b position.
    const bDoc = makeVideoDoc();
    (bDoc.outputs[0] as VideoOutput).tracks[0].clips[1].x = 999;
    const updateB = sendUpdate(docB, bDoc, lastB);

    // Cross-apply updates.
    Y.applyUpdate(docB, updateA);
    Y.applyUpdate(docA, updateB);

    const mergedA = rebuildDocFromY(docA.getMap(Y_DOC));
    const mergedB = rebuildDocFromY(docB.getMap(Y_DOC));

    expect(mergedA).toBeTruthy();
    expect(deepEqual(mergedA, mergedB)).toBe(true);
    const clips = (mergedA!.outputs[0] as VideoOutput).tracks[0].clips;
    expect(clips.find((c) => c.id === 'clip-a')?.opacity).toBe(0.5);
    expect(clips.find((c) => c.id === 'clip-b')?.x).toBe(999);
  });

  it('keeps image mode as whole-doc JSON string', () => {
    const ydoc = new Y.Doc();
    const docMap = ydoc.getMap(Y_DOC);
    const imageDoc: DesignerDoc = {
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-1',
          formatId: 'ig-post',
          name: 'IG Post',
          width: 1080,
          height: 1080,
          background: '#ffffff',
          children: [],
        },
      ],
    };

    const last: { current: DesignerDoc | null } = { current: null };
    sendUpdate(ydoc, imageDoc, last);

    expect(docMap.get('mode')).toBe('image');
    expect(typeof docMap.get('data')).toBe('string');
    expect(docMap.has('outputs')).toBe(false);
    expect(rebuildDocFromY(docMap)).toEqual(imageDoc);
  });

  it('reconstructs video keyframes as fine-grained shared types', () => {
    const ydoc = new Y.Doc();
    const doc = makeVideoDoc();
    (doc.outputs[0] as VideoOutput).tracks[0].clips[0].keyframes = [
      { tMs: 0, props: { x: 0, opacity: 1 }, ease: 'linear' },
      { tMs: 1000, props: { x: 100, opacity: 0.5 }, ease: 'easeInOut' },
    ];

    const last: { current: DesignerDoc | null } = { current: null };
    sendUpdate(ydoc, doc, last);

    const docMap = ydoc.getMap(Y_DOC);
    const yClip = docMap
      .get('outputs')
      ?.toArray()[0]
      ?.get('tracks')
      ?.toArray()[0]
      ?.get('clips')
      ?.toArray()[0];

    expect(yClip).toBeInstanceOf(Y.Map);
    const yKeyframes = yClip.get('keyframes') as Y.Array<Y.Map<any>>;
    expect(yKeyframes).toBeInstanceOf(Y.Array);
    expect(yKeyframes.length).toBe(2);
    expect(yKeyframes.get(0).get('tMs')).toBe(0);
    expect(yKeyframes.get(1).get('ease')).toBe('easeInOut');

    const rebuilt = rebuildDocFromY(docMap);
    const clip = (rebuilt!.outputs[0] as VideoOutput).tracks[0].clips[0];
    expect(clip.keyframes).toHaveLength(2);
    expect(clip.keyframes?.[1].props).toEqual({ x: 100, opacity: 0.5 });
  });

  it('round-trips text reveals and caption styles to peers and reloads', () => {
    const author = new Y.Doc();
    const peer = new Y.Doc();
    const doc = makeVideoDoc();
    const clips = (doc.outputs[0] as VideoOutput).tracks[0].clips;
    clips[0].textReveal = { mode: 'chars', durationMs: 1600, offsetMs: 800 };
    clips[1].captionStyle = {
      preset: 'box-highlight',
      activeColor: '#111827',
      inactiveColor: '#ffffff',
      spokenColor: '#94a3b8',
      highlightColor: '#facc15',
    };
    const lastAuthor: { current: DesignerDoc | null } = { current: null };

    Y.applyUpdate(peer, sendUpdate(author, doc, lastAuthor));
    const peerClips = (rebuildDocFromY(peer.getMap(Y_DOC))!.outputs[0] as VideoOutput)
      .tracks[0].clips;
    expect(peerClips[0].textReveal).toEqual(clips[0].textReveal);
    expect(peerClips[1].captionStyle).toEqual(clips[1].captionStyle);

    const peerDoc = rebuildDocFromY(peer.getMap(Y_DOC))!;
    (peerDoc.outputs[0] as VideoOutput).tracks[0].clips[1].x = 250;
    const lastPeer: { current: DesignerDoc | null } = { current: deepClone(peerDoc) };
    Y.applyUpdate(author, sendUpdate(peer, peerDoc, lastPeer));
    const mergedClips = (rebuildDocFromY(author.getMap(Y_DOC))!.outputs[0] as VideoOutput)
      .tracks[0].clips;
    expect(mergedClips[0].textReveal).toEqual(clips[0].textReveal);
    expect(mergedClips[1].captionStyle).toEqual(clips[1].captionStyle);
    expect(mergedClips[1].x).toBe(250);

    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(peer));
    const reloadedClips = (rebuildDocFromY(reloaded.getMap(Y_DOC))!.outputs[0] as VideoOutput)
      .tracks[0].clips;
    expect(reloadedClips[0].textReveal).toEqual(clips[0].textReveal);
    expect(reloadedClips[1].captionStyle).toEqual(clips[1].captionStyle);
  });

  it('round-trips every optional clip field to a peer', () => {
    const author = new Y.Doc();
    const peer = new Y.Doc();
    const doc = makeVideoDoc();
    const clips = (doc.outputs[0] as VideoOutput).tracks[0].clips;
    const everyField: VideoClip = {
      id: clips[0].id,
      startMs: clips[0].startMs,
      endMs: clips[0].endMs,
      trimInMs: 100,
      trimOutMs: 200,
      originId: 'origin-1',
      groupId: 'group-1',
      src: '/uploads/acme/source.mp4',
      fileId: 'file-1',
      mediaType: 'video',
      maskSrc: '/uploads/acme/mask.png',
      maskFileId: 'mask-file-1',
      maskEnabled: true,
      originalSrc: '/uploads/acme/original.mp4',
      originalFileId: 'original-file-1',
      qr: {
        value: 'https://postmill.ai',
        foreground: '#000000',
        background: '#ffffff',
        errorCorrection: 'M',
        margin: 4,
      },
      smartFilters: [{ id: 'brightness', params: { amount: 0.2 }, enabled: true }],
      motionBlur: { enabled: true, shutterAngle: 180, samples: 8 },
      x: 12,
      y: 24,
      width: 320,
      height: 180,
      rotation: 15,
      opacity: 0.9,
      text: 'Hello collaborators',
      textOrientation: 'vertical',
      fontFamily: 'Inter',
      fontSize: 48,
      fontWeight: 700,
      fontStyle: 'italic',
      textExtrusion: { depth: 12, angle: 45, color: '#111111', opacity: 0.6 },
      textStroke: { color: '#ffffff', width: 2 },
      fill: '#111827',
      fillGradient: {
        type: 'linear',
        angle: 90,
        stops: [
          { offset: 0, color: '#111827' },
          { offset: 1, color: '#f9fafb' },
        ],
      },
      align: 'center',
      volume: 0.7,
      fadeInMs: 250,
      fadeOutMs: 500,
      keyframes: [
        { tMs: 0, props: { x: 0, opacity: 1 }, ease: 'linear' },
        { tMs: 1000, props: { x: 100, opacity: 0.5 }, ease: 'easeInOut' },
      ],
      textReveal: { mode: 'chars', durationMs: 1600, offsetMs: 800 },
      naturalWidth: 1920,
      naturalHeight: 1080,
      transitionIn: { type: 'fade', durationMs: 300 },
      transitionOut: { type: 'slide', durationMs: 300, direction: 'left' },
      speed: 1.25,
      speedCurve: [
        { atMs: 0, speed: 1 },
        { atMs: 1000, speed: 2 },
      ],
      reverse: true,
      freezeAtMs: 1200,
      filters: ['blur(2px)'],
      blendMode: 'multiply',
      frames: [{ url: '/uploads/acme/frame.png', durationMs: 100 }],
      words: [{ word: 'Hello', startMs: 0, endMs: 300 }],
      wordsOffsetMs: 400,
      captionStyle: {
        preset: 'karaoke',
        activeColor: '#facc15',
        spokenColor: '#facc15',
        inactiveColor: '#94a3b8',
        highlightColor: '#111827',
      },
      beats: [0, 500, 1000],
      voiceover: {
        script: 'Hello there',
        voice: 'alloy',
        instructions: 'warm',
        provider: 'openai',
      },
      shape: 'rect',
      sides: 6,
      innerRatio: 0.5,
      stroke: '#000000',
      strokeWidth: 3,
      borderRadius: [4, 8, 12, 16],
      crop: { x: 0, y: 0, width: 100, height: 100 },
      fitMode: 'cover',
      focalPoint: { x: 0.5, y: 0.5 },
    };
    clips[0] = everyField;
    const lastAuthor: { current: DesignerDoc | null } = { current: null };

    Y.applyUpdate(peer, sendUpdate(author, doc, lastAuthor));
    const rebuilt = (rebuildDocFromY(peer.getMap(Y_DOC))!.outputs[0] as VideoOutput)
      .tracks[0].clips[0];

    for (const key of Object.keys(everyField) as (keyof VideoClip)[]) {
      expect(deepEqual(rebuilt[key], everyField[key]), `${String(key)} survived the peer rebuild`).toBe(
        true
      );
    }
  });

  it('keeps a concurrent corner-radius and filter edit when a peer edits another field', () => {
    const author = new Y.Doc();
    const peer = new Y.Doc();
    author.clientID = 1;
    peer.clientID = 2;

    const baseDoc = makeVideoDoc();
    const baseClip = (baseDoc.outputs[0] as VideoOutput).tracks[0].clips[0];
    baseClip.borderRadius = [1, 2, 3, 4];
    baseClip.filters = ['blur(1px)'];
    baseClip.x = 0;
    const lastAuthor: { current: DesignerDoc | null } = { current: null };
    Y.applyUpdate(peer, sendUpdate(author, baseDoc, lastAuthor));

    // Author changes only the tuple radius and the filter stack.
    const authorDoc = deepClone(baseDoc);
    const authorClip = (authorDoc.outputs[0] as VideoOutput).tracks[0].clips[0];
    authorClip.borderRadius = [9, 9, 9, 9];
    authorClip.filters = ['blur(4px)'];
    const authorUpdate = sendUpdate(author, authorDoc, lastAuthor);

    // Peer changes only the position, starting from the shared base.
    const peerDoc = deepClone(baseDoc);
    (peerDoc.outputs[0] as VideoOutput).tracks[0].clips[0].x = 50;
    const lastPeer: { current: DesignerDoc | null } = { current: deepClone(baseDoc) };
    const peerUpdate = sendUpdate(peer, peerDoc, lastPeer);

    Y.applyUpdate(peer, authorUpdate);
    Y.applyUpdate(author, peerUpdate);

    const merged = (rebuildDocFromY(author.getMap(Y_DOC))!.outputs[0] as VideoOutput)
      .tracks[0].clips[0];
    expect(merged.x).toBe(50);
    expect(merged.borderRadius).toEqual([9, 9, 9, 9]);
    expect(merged.filters).toEqual(['blur(4px)']);
  });

  it('synchronizes timed text changes and removals while keeping legacy maps fieldless', () => {
    const ydoc = new Y.Doc();
    const doc = makeVideoDoc();
    const clip = (doc.outputs[0] as VideoOutput).tracks[0].clips[0];
    const last: { current: DesignerDoc | null } = { current: null };
    sendUpdate(ydoc, doc, last);

    const docMap = ydoc.getMap(Y_DOC);
    const yClip = () => docMap
      .get('outputs')
      ?.toArray()[0]
      ?.get('tracks')
      ?.toArray()[0]
      ?.get('clips')
      ?.toArray()[0] as Y.Map<any>;
    const rebuiltClip = () => (rebuildDocFromY(docMap)!.outputs[0] as VideoOutput)
      .tracks[0].clips[0];
    expect(yClip().has('textReveal')).toBe(false);
    expect(yClip().has('captionStyle')).toBe(false);
    expect(rebuiltClip().textReveal).toBeUndefined();
    expect(rebuiltClip().captionStyle).toBeUndefined();

    clip.textReveal = { mode: 'chars', durationMs: 1200, offsetMs: 300 };
    clip.captionStyle = { preset: 'word-pop', activeColor: '#ffffff' };
    sendUpdate(ydoc, doc, last);
    expect(rebuiltClip().textReveal).toEqual(clip.textReveal);
    expect(rebuiltClip().captionStyle).toEqual(clip.captionStyle);

    clip.textReveal = { mode: 'words', durationMs: 900, offsetMs: 150 };
    clip.captionStyle = { preset: 'karaoke', spokenColor: '#facc15' };
    sendUpdate(ydoc, doc, last);
    expect(rebuiltClip().textReveal).toEqual(clip.textReveal);
    expect(rebuiltClip().captionStyle).toEqual(clip.captionStyle);

    clip.textReveal = undefined;
    clip.captionStyle = undefined;
    sendUpdate(ydoc, doc, last);
    expect(yClip().has('textReveal')).toBe(false);
    expect(yClip().has('captionStyle')).toBe(false);
    expect(rebuiltClip().textReveal).toBeUndefined();
    expect(rebuiltClip().captionStyle).toBeUndefined();
  });

  it('preserves active static geometry while reconciling a remote document on release', () => {
    const store = createDesignerStore();
    const shape = (id: string, x: number) => ({
      id,
      type: 'shape' as const,
      shape: 'rect' as const,
      x,
      y: 20,
      width: 100,
      height: 80,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
    });
    store.getState().addElement(shape('moving', 10));
    store.getState().addElement(shape('remote-edit', 300));
    const before = store.getState().doc;
    store.getState().setSelectedIds(['moving']);
    store.getState().beginGesture();
    store.getState().updateElementsEphemeral([{ id: 'moving', updates: { x: 65 } }]);
    const remote = deepClone(before);
    remote.outputs[0].children[1].x = 350;
    remote.outputs[0].name = 'Remote output name';

    applyRemoteDoc(store, remote);
    expect(store.getState().doc.outputs[0].children[0].x).toBe(65);
    expect(store.getState().doc.outputs[0].children[1].x).toBe(350);
    expect(store.getState().doc.outputs[0].name).toBe('Remote output name');
    expect(before.outputs[0].children[0].x).toBe(10);

    store.getState().commitElementGesture([{ id: 'moving', updates: { x: 65 } }]);
    store.getState().endGesture();
    expect(store.getState().doc.outputs[0].children[0].x).toBe(65);
    expect(store.getState().doc.outputs[0].children[1].x).toBe(350);
    store.getState().undo();
    expect(store.getState().doc.outputs[0].children[0].x).toBe(10);
  });

  it('holds selected clip geometry and keyframes without discarding other remote clip edits', () => {
    const store = createDesignerStore();
    store.getState().loadDesign(makeVideoDoc(), 'video-hold', 'Video hold');
    const before = store.getState().doc;
    store.getState().setSelectedClips([{ trackId: 'track-1', clipId: 'clip-a' }]);
    store.getState().beginGesture();
    store.getState().updateClipSilent(0, 'track-1', 'clip-a', {
      x: 75,
      keyframes: [{ tMs: 0, props: { x: 75 }, ease: 'linear' }],
    });
    const remote = deepClone(before);
    (remote.outputs[0] as VideoOutput).tracks[0].clips[1].opacity = 0.25;

    applyRemoteDoc(store, remote);
    const clips = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(clips[0].x).toBe(75);
    expect(clips[0].keyframes?.[0].props.x).toBe(75);
    expect(clips[1].opacity).toBe(0.25);
    store.getState().pushHistory('edit_clip_geometry');
    store.getState().endGesture();
    expect(store.getState().gestureDepth).toBe(0);
  });

  it('suppresses broadcasts during a gesture and sends the latest document once on release', () => {
    const store = createDesignerStore();
    const sendUpdate = vi.fn();
    const unsubscribe = createCollaborationSubscription(store, sendUpdate);
    expect(sendUpdate).toHaveBeenCalledTimes(1);

    store.getState().beginGesture();
    const remote = deepClone(store.getState().doc);
    remote.outputs[0].name = 'Changed during hold';
    applyRemoteDoc(store, remote);
    expect(sendUpdate).toHaveBeenCalledTimes(1);

    store.getState().endGesture();
    expect(sendUpdate).toHaveBeenCalledTimes(2);
    expect(sendUpdate.mock.calls[1][0]).toBe(store.getState().doc);
    unsubscribe();
  });

  it('carries and clears video shape strokes, gradient fills, and text outlines', () => {
    const ydoc = new Y.Doc();
    const doc = makeVideoDoc();
    const clip = (doc.outputs[0] as VideoOutput).tracks[0].clips[0];
    clip.shape = 'star';
    clip.sides = 7;
    clip.innerRatio = 0.3;
    clip.stroke = '#123456';
    clip.strokeWidth = 0;
    clip.fillGradient = {
      type: 'linear',
      stops: [{ offset: 0, color: '#000000' }, { offset: 1, color: '#ffffff' }],
    };
    clip.textStroke = { color: '#123456', width: 3 };
    const last: { current: DesignerDoc | null } = { current: null };
    sendUpdate(ydoc, doc, last);

    let rebuiltClip = (rebuildDocFromY(ydoc.getMap(Y_DOC))!.outputs[0] as VideoOutput).tracks[0].clips[0];
    expect(rebuiltClip.shape).toBe('star');
    expect(rebuiltClip.sides).toBe(7);
    expect(rebuiltClip.innerRatio).toBe(0.3);
    expect(rebuiltClip.stroke).toBe('#123456');
    expect(rebuiltClip.strokeWidth).toBe(0);
    expect(rebuiltClip.fillGradient).toEqual(clip.fillGradient);
    expect(rebuiltClip.textStroke).toEqual(clip.textStroke);

    clip.shape = undefined;
    clip.sides = undefined;
    clip.innerRatio = undefined;
    clip.stroke = undefined;
    clip.strokeWidth = 4;
    clip.fillGradient = undefined;
    clip.textStroke = undefined;
    sendUpdate(ydoc, doc, last);
    rebuiltClip = (rebuildDocFromY(ydoc.getMap(Y_DOC))!.outputs[0] as VideoOutput).tracks[0].clips[0];
    expect(rebuiltClip.shape).toBeUndefined();
    expect(rebuiltClip.sides).toBeUndefined();
    expect(rebuiltClip.innerRatio).toBeUndefined();
    expect(rebuiltClip.stroke).toBeUndefined();
    expect(rebuiltClip.strokeWidth).toBe(4);
    expect(rebuiltClip.fillGradient).toBeUndefined();
    expect(rebuiltClip.textStroke).toBeUndefined();
  });

  it('synchronizes frozen output flags in both directions', () => {
    const source = new Y.Doc();
    const peer = new Y.Doc();
    const doc = makeVideoDoc();
    (doc.outputs[0] as VideoOutput).frozen = true;
    const last: { current: DesignerDoc | null } = { current: null };

    Y.applyUpdate(peer, sendUpdate(source, doc, last));
    expect((rebuildDocFromY(peer.getMap(Y_DOC))!.outputs[0] as VideoOutput).frozen).toBe(true);

    (doc.outputs[0] as VideoOutput).frozen = undefined;
    Y.applyUpdate(peer, sendUpdate(source, doc, last));
    const rebuilt = rebuildDocFromY(peer.getMap(Y_DOC))!;
    expect((rebuilt.outputs[0] as VideoOutput).frozen).toBeUndefined();
    expect(peer.getMap(Y_DOC).get('outputs')?.toArray()[0].has('frozen')).toBe(false);
  });

  it('applies remote documents through the trusted replacement path', () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().setOutputFrozen(0, true);
    const remote = makeVideoDoc();
    remote.outputs[0].name = 'Remote replacement';
    (remote.outputs[0] as VideoOutput).frozen = true;

    applyRemoteDoc(store, remote);

    expect(store.getState().doc.outputs[0].name).toBe('Remote replacement');
    expect(store.getState().doc.outputs[0].frozen).toBe(true);
  });

  it('does not notify when the rebuilt doc is unchanged', () => {
    const ydoc = new Y.Doc();
    const docMap = ydoc.getMap(Y_DOC);
    const onRemoteDoc = vi.fn();
    let lastRebuilt: DesignerDoc | null = null;

    ydoc.on('update', (_update, origin) => {
      if (origin === 'local') return;
      const rebuilt = rebuildDocFromY(docMap);
      if (!rebuilt) return;
      if (deepEqual(lastRebuilt, rebuilt)) return;
      lastRebuilt = JSON.parse(JSON.stringify(rebuilt));
      onRemoteDoc(rebuilt);
    });

    const doc = makeVideoDoc();
    const last: { current: DesignerDoc | null } = { current: null };
    Y.applyUpdate(ydoc, sendUpdate(new Y.Doc(), doc, last));
    expect(onRemoteDoc).toHaveBeenCalledTimes(1);

    // Applying the same state again should not trigger another notification.
    Y.applyUpdate(ydoc, sendUpdate(new Y.Doc(), doc, { current: null }));
    expect(onRemoteDoc).toHaveBeenCalledTimes(1);
  });
});


describe('motion path collaboration', () => {
  const motionPath = {
    points: [{ x: 10, y: 20, tMs: 0 }, { x: 200, y: 300, tMs: 1000 }],
    ease: 'easeInOut' as const,
    followRotation: true,
  };

  it('round-trips paths and keeps them when a peer edits another clip', () => {
    const author = new Y.Doc();
    const peer = new Y.Doc();
    const doc = makeVideoDoc();
    (doc.outputs[0] as VideoOutput).tracks[0].clips[0].motionPath = motionPath;
    const lastAuthor: { current: DesignerDoc | null } = { current: null };
    Y.applyUpdate(peer, sendUpdate(author, doc, lastAuthor));

    const peerDoc = rebuildDocFromY(peer.getMap(Y_DOC))!;
    expect((peerDoc.outputs[0] as VideoOutput).tracks[0].clips[0].motionPath).toEqual(motionPath);
    (peerDoc.outputs[0] as VideoOutput).tracks[0].clips[1].opacity = 0.35;
    const lastPeer: { current: DesignerDoc | null } = {
      current: rebuildDocFromY(peer.getMap(Y_DOC)),
    };
    Y.applyUpdate(author, sendUpdate(peer, peerDoc, lastPeer));
    const merged = rebuildDocFromY(author.getMap(Y_DOC))!;
    const clips = (merged.outputs[0] as VideoOutput).tracks[0].clips;
    expect(clips[0].motionPath).toEqual(motionPath);
    expect(clips[1].opacity).toBe(0.35);
  });

  it('preserves an in-progress local path during a remote update', () => {
    const store = createDesignerStore();
    store.getState().loadDesign(makeVideoDoc(), 'motion-gesture', 'Motion gesture');
    const before = store.getState().doc;
    store.getState().setSelectedClips([{ trackId: 'track-1', clipId: 'clip-a' }]);
    store.getState().beginGesture();
    store.getState().updateClipSilent(0, 'track-1', 'clip-a', { motionPath });
    const remote = deepClone(before);
    (remote.outputs[0] as VideoOutput).tracks[0].clips[1].opacity = 0.25;

    applyRemoteDoc(store, remote);

    const clips = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(clips[0].motionPath).toEqual(motionPath);
    expect(clips[1].opacity).toBe(0.25);
    store.getState().endGesture();
  });
});
