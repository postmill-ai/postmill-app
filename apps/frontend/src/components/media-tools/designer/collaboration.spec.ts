import type { DesignerOutput } from './designer.store';
import { describe, it, expect, vi } from 'vitest';
import * as Y from 'yjs';
import {
  StrictVideoOutputSchema,
  StrictVideoTrackSchema,
  VideoDocStrictSchema,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { createDesignerStore, type DesignerDoc, type VideoClip, type VideoOutput } from './designer.store';
import {
  applyRemoteDoc,
  createCollaborationSubscription,
  deepClone,
  deepEqual,
  DOC_JSON_KEYS,
  DOC_SCALAR_KEYS,
  OUTPUT_JSON_KEYS,
  rebuildDocFromY,
  syncVideoDocToY,
  TRACK_SCALAR_KEYS,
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
    const yClip = (docMap.get('outputs') as Y.Array<Y.Map<any>>)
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

  it('round-trips keyframe animation presets to peers and reloads', () => {
    const author = new Y.Doc();
    const peer = new Y.Doc();
    const doc = makeVideoDoc();
    const animationPreset = {
      name: 'Pulse',
      category: 'emphasis' as const,
      loop: true,
      base: { x: 0, y: 0, width: 400, height: 300, rotation: 0, fontSize: 16 },
    };
    (doc.outputs[0] as VideoOutput).tracks[0].clips[0].keyframes = [
      { tMs: 0, props: { width: 400 }, animationPreset },
      { tMs: 300, props: { width: 440 }, animationPreset },
      { tMs: 600, props: { width: 400 }, animationPreset },
    ];
    const lastAuthor: { current: DesignerDoc | null } = { current: null };

    Y.applyUpdate(peer, sendUpdate(author, doc, lastAuthor));
    const peerClip = (rebuildDocFromY(peer.getMap(Y_DOC))!.outputs[0] as VideoOutput)
      .tracks[0].clips[0];
    expect(peerClip.keyframes?.map((frame) => frame.animationPreset)).toEqual([
      animationPreset,
      animationPreset,
      animationPreset,
    ]);

    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(peer));
    const reloadedClip = (rebuildDocFromY(reloaded.getMap(Y_DOC))!.outputs[0] as VideoOutput)
      .tracks[0].clips[0];
    expect(reloadedClip.keyframes).toEqual(peerClip.keyframes);
  });

  it('synchronizes animation preset changes and removals on existing keyframes', () => {
    const ydoc = new Y.Doc();
    const doc = makeVideoDoc();
    const clip = (doc.outputs[0] as VideoOutput).tracks[0].clips[0];
    clip.keyframes = [{ tMs: 0, props: { opacity: 1 } }];
    const last: { current: DesignerDoc | null } = { current: null };
    sendUpdate(ydoc, doc, last);

    const docMap = ydoc.getMap(Y_DOC);
    const yKeyframe = () => (docMap.get('outputs') as Y.Array<Y.Map<any>>)
      ?.toArray()[0]
      ?.get('tracks')
      ?.toArray()[0]
      ?.get('clips')
      ?.toArray()[0]
      ?.get('keyframes')
      ?.get(0) as Y.Map<any>;
    expect(yKeyframe().has('animationPreset')).toBe(false);
    expect((rebuildDocFromY(docMap)!.outputs[0] as VideoOutput).tracks[0].clips[0]
      .keyframes?.[0].animationPreset).toBeUndefined();

    clip.keyframes[0].animationPreset = { name: 'Pulse', category: 'emphasis', loop: true };
    sendUpdate(ydoc, doc, last);
    expect((rebuildDocFromY(docMap)!.outputs[0] as VideoOutput).tracks[0].clips[0]
      .keyframes?.[0].animationPreset).toEqual({ name: 'Pulse', category: 'emphasis', loop: true });

    clip.keyframes[0].animationPreset = undefined;
    sendUpdate(ydoc, doc, last);
    expect(yKeyframe().has('animationPreset')).toBe(false);
    expect((rebuildDocFromY(docMap)!.outputs[0] as VideoOutput).tracks[0].clips[0]
      .keyframes?.[0].animationPreset).toBeUndefined();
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
    const yClip = () => (docMap.get('outputs') as Y.Array<Y.Map<any>>)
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
    (remote.outputs[0] as DesignerOutput).children[1].x = 350;
    remote.outputs[0].name = 'Remote output name';

    applyRemoteDoc(store, remote);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].x).toBe(65);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[1].x).toBe(350);
    expect(store.getState().doc.outputs[0].name).toBe('Remote output name');
    expect((before.outputs[0] as DesignerOutput).children[0].x).toBe(10);

    store.getState().commitElementGesture([{ id: 'moving', updates: { x: 65 } }]);
    store.getState().endGesture();
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].x).toBe(65);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[1].x).toBe(350);
    store.getState().undo();
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].x).toBe(10);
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

  it('keeps the local clip selection and held geometry across repeated remote updates', () => {
    const store = createDesignerStore();
    store.getState().loadDesign(makeVideoDoc(), 'video-repeat-hold', 'Video repeat hold');
    const before = store.getState().doc;
    const selection = { outputIndex: 0, trackId: 'track-1', clipId: 'clip-a' };
    store.getState().setSelectedClip(selection);
    store.getState().beginGesture();
    store.getState().updateClipSilent(0, 'track-1', 'clip-a', { x: 75 });
    const firstRemote = deepClone(before);
    (firstRemote.outputs[0] as VideoOutput).tracks[0].clips[1].opacity = 0.25;

    applyRemoteDoc(store, firstRemote);

    expect(store.getState().selectedClip).toEqual(selection);
    expect(store.getState().selectedClips).toEqual([{ trackId: 'track-1', clipId: 'clip-a' }]);
    const secondRemote = deepClone(firstRemote);
    (secondRemote.outputs[0] as VideoOutput).tracks[0].clips[1].opacity = 0.4;
    applyRemoteDoc(store, secondRemote);

    const clips = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(clips[0].x).toBe(75);
    expect(clips[1].opacity).toBe(0.4);
    store.getState().endGesture();
  });

  it('drops a clip selection whose clip the remote document removed', () => {
    const store = createDesignerStore();
    store.getState().loadDesign(makeVideoDoc(), 'video-remote-removal', 'Video remote removal');
    store.getState().setSelectedClip({ outputIndex: 0, trackId: 'track-1', clipId: 'clip-a' });
    const remote = deepClone(store.getState().doc);
    (remote.outputs[0] as VideoOutput).tracks[0].clips.splice(0, 1);

    applyRemoteDoc(store, remote);

    expect(store.getState().selectedClip).toBeNull();
    expect(store.getState().selectedClips).toEqual([]);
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
    expect((peer.getMap(Y_DOC).get('outputs') as Y.Array<Y.Map<any>>)?.toArray()[0].has('frozen')).toBe(false);
  });

  it('round-trips track, output and document fields', () => {
    const author = new Y.Doc();
    const peer = new Y.Doc();
    const doc = makeVideoDoc();
    const output = doc.outputs[0] as VideoOutput;
    const track = output.tracks[0];
    output.markers = [
      { id: 'marker-1', name: 'Hook', tMs: 1200 },
      { id: 'marker-2', tMs: 4800 },
    ];
    output.bg = { type: 'color', color: '#101828' };
    track.name = 'Dialogue';
    track.muted = true;
    track.locked = true;
    track.hidden = true;
    doc.brandProfileId = 'brand-1';
    doc.characterReferences = [
      { fileId: 'char-file-1', src: '/uploads/acme/char.png', name: 'Host' },
    ];
    doc.symbols = [
      { id: 'symbol-1', name: 'Badge', width: 120, height: 60, children: [] },
    ];

    const lastAuthor: { current: DesignerDoc | null } = { current: null };
    Y.applyUpdate(peer, sendUpdate(author, doc, lastAuthor));

    const peerDoc = rebuildDocFromY(peer.getMap(Y_DOC))!;
    const peerOutput = peerDoc.outputs[0] as VideoOutput;
    expect(peerDoc.brandProfileId).toBe('brand-1');
    expect(peerDoc.characterReferences).toEqual(doc.characterReferences);
    expect(peerDoc.symbols).toEqual(doc.symbols);
    expect(peerOutput.markers).toEqual(output.markers);
    expect(peerOutput.bg).toEqual(output.bg);
    expect(peerOutput.tracks[0].name).toBe('Dialogue');
    expect(peerOutput.tracks[0].muted).toBe(true);
    expect(peerOutput.tracks[0].locked).toBe(true);
    expect(peerOutput.tracks[0].hidden).toBe(true);

    // A peer resave must not drop the fields it rebuilt.
    peerOutput.name = 'Peer renamed';
    const lastPeer: { current: DesignerDoc | null } = { current: deepClone(peerDoc) };
    Y.applyUpdate(author, sendUpdate(peer, peerDoc, lastPeer));
    const merged = rebuildDocFromY(author.getMap(Y_DOC))!;
    const mergedOutput = merged.outputs[0] as VideoOutput;
    expect(mergedOutput.name).toBe('Peer renamed');
    expect(merged.brandProfileId).toBe('brand-1');
    expect(merged.characterReferences).toEqual(doc.characterReferences);
    expect(merged.symbols).toEqual(doc.symbols);
    expect(mergedOutput.markers).toEqual(output.markers);
    expect(mergedOutput.bg).toEqual(output.bg);
    expect(mergedOutput.tracks[0].name).toBe('Dialogue');
    expect(mergedOutput.tracks[0].muted).toBe(true);
    expect(mergedOutput.tracks[0].locked).toBe(true);
    expect(mergedOutput.tracks[0].hidden).toBe(true);

    // A reload from the encoded Yjs state keeps them too.
    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(peer));
    const reloadedDoc = rebuildDocFromY(reloaded.getMap(Y_DOC))!;
    expect(reloadedDoc.brandProfileId).toBe('brand-1');
    expect(reloadedDoc.characterReferences).toEqual(doc.characterReferences);
    expect(reloadedDoc.symbols).toEqual(doc.symbols);
    expect((reloadedDoc.outputs[0] as VideoOutput).markers).toEqual(output.markers);
    expect((reloadedDoc.outputs[0] as VideoOutput).bg).toEqual(output.bg);
  });

  it('keeps explicit null brand profiles and clears optional fields', () => {
    const ydoc = new Y.Doc();
    const doc = makeVideoDoc();
    const output = doc.outputs[0] as VideoOutput;
    const last: { current: DesignerDoc | null } = { current: null };

    doc.brandProfileId = null;
    sendUpdate(ydoc, doc, last);
    const docMap = ydoc.getMap(Y_DOC);
    const rebuilt = () => rebuildDocFromY(docMap)!;
    expect(rebuilt().brandProfileId).toBeNull();

    doc.brandProfileId = undefined;
    output.markers = [];
    output.bg = { type: 'gradient', gradient: { type: 'linear', stops: [] } };
    output.tracks[0].name = 'Named';
    sendUpdate(ydoc, doc, last);
    expect('brandProfileId' in rebuilt()).toBe(false);
    expect(rebuilt().outputs[0]).toHaveProperty('markers', []);
    expect((rebuilt().outputs[0] as VideoOutput).bg).toEqual(output.bg);
    expect((rebuilt().outputs[0] as VideoOutput).tracks[0].name).toBe('Named');

    doc.outputs[0] = { ...output, markers: undefined, bg: undefined };
    (doc.outputs[0] as VideoOutput).tracks[0].name = undefined;
    sendUpdate(ydoc, doc, last);
    const yOutput = (docMap.get('outputs') as Y.Array<Y.Map<any>>)?.toArray()[0];
    expect(yOutput.has('markers')).toBe(false);
    expect(yOutput.has('bg')).toBe(false);
    expect(yOutput.get('tracks').toArray()[0].has('name')).toBe(false);
    expect((rebuilt().outputs[0] as VideoOutput).markers).toBeUndefined();
    expect((rebuilt().outputs[0] as VideoOutput).bg).toBeUndefined();
    expect((rebuilt().outputs[0] as VideoOutput).tracks[0].name).toBeUndefined();
  });

  it('keeps a legacy map without track, output or doc fields fieldless', () => {
    const ydoc = new Y.Doc();
    const doc = makeVideoDoc();
    const last: { current: DesignerDoc | null } = { current: null };
    sendUpdate(ydoc, doc, last);

    const docMap = ydoc.getMap(Y_DOC);
    const rebuilt = rebuildDocFromY(docMap)!;
    expect('brandProfileId' in rebuilt).toBe(false);
    expect('characterReferences' in rebuilt).toBe(false);
    expect('symbols' in rebuilt).toBe(false);
    const output = rebuilt.outputs[0] as VideoOutput;
    expect('markers' in output).toBe(false);
    expect('bg' in output).toBe(false);
    expect('name' in output.tracks[0]).toBe(false);
    expect('muted' in output.tracks[0]).toBe(false);
    expect('locked' in output.tracks[0]).toBe(false);
    expect('hidden' in output.tracks[0]).toBe(false);
  });

  it('round-trips every DOC_SCALAR_KEYS entry', () => {
    const author = new Y.Doc();
    const doc = makeVideoDoc();
    for (const key of DOC_SCALAR_KEYS) {
      (doc as any)[key] = `probe-${key}`;
    }
    const lastAuthor: { current: DesignerDoc | null } = { current: null };
    sendUpdate(author, doc, lastAuthor);

    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(author));
    const rebuilt = rebuildDocFromY(peer.getMap(Y_DOC))!;
    for (const key of DOC_SCALAR_KEYS) {
      expect((rebuilt as any)[key]).toBe(`probe-${key}`);
    }
  });

  it('synchronizes every doc, output and track schema key', () => {
    const shapeKeys = (schema: unknown): string[] => {
      const base = (schema as any)?._def?.schema ?? schema;
      if (!base?.shape) throw new Error('schema has no object shape');
      return Object.keys(base.shape);
    };

    const docKeys = shapeKeys(VideoDocStrictSchema);
    const outputKeys = shapeKeys(StrictVideoOutputSchema);
    const trackKeys = shapeKeys(StrictVideoTrackSchema);

    const docHandled = new Set([
      'version',
      'mode',
      'outputs',
      'attribution',
      ...DOC_SCALAR_KEYS,
      ...DOC_JSON_KEYS,
    ]);
    const outputHandled = new Set([
      'id',
      'formatId',
      'name',
      'width',
      'height',
      'fps',
      'durationMs',
      'frozen',
      'tracks',
      ...OUTPUT_JSON_KEYS,
    ]);
    const trackHandled = new Set(['id', 'type', 'clips', ...TRACK_SCALAR_KEYS]);

    expect(docKeys.filter((key) => !docHandled.has(key))).toEqual([]);
    expect(outputKeys.filter((key) => !outputHandled.has(key))).toEqual([]);
    expect(trackKeys.filter((key) => !trackHandled.has(key))).toEqual([]);

    // The sync lists cannot reference a key the schema dropped.
    expect([...DOC_SCALAR_KEYS, ...DOC_JSON_KEYS].filter((key) => !docKeys.includes(key))).toEqual([]);
    expect(OUTPUT_JSON_KEYS.filter((key) => !outputKeys.includes(key))).toEqual([]);
    expect(TRACK_SCALAR_KEYS.filter((key) => !trackKeys.includes(key))).toEqual([]);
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

describe('generated clip job id idempotency across peers', () => {
  it('keeps the job id through the Yjs round-trip', () => {
    const ydoc = new Y.Doc();
    const doc = makeVideoDoc();
    (doc.outputs[0] as VideoOutput).tracks[0].clips[0].jobId = 'job-1';
    const last: { current: DesignerDoc | null } = { current: null };
    sendUpdate(ydoc, doc, last);

    const rebuilt = rebuildDocFromY(ydoc.getMap(Y_DOC))!;
    expect((rebuilt.outputs[0] as VideoOutput).tracks[0].clips[0].jobId).toBe('job-1');
    expect((rebuilt.outputs[0] as VideoOutput).tracks[0].clips[1].jobId).toBeUndefined();
  });

  it('collapses two peers landing the same job into one clip on both sides', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const lastA: { current: DesignerDoc | null } = { current: null };
    const lastB: { current: DesignerDoc | null } = { current: null };
    const base = makeVideoDoc();
    (base.outputs[0] as VideoOutput).tracks[0].clips = [];
    Y.applyUpdate(docB, sendUpdate(docA, base, lastA));
    lastB.current = deepClone(base);

    // X's live poll and Y's remount re-attach both land the same job, each at
    // its own playhead, before either sees the other's insert.
    const aDoc = deepClone(base);
    (aDoc.outputs[0] as VideoOutput).tracks[0].clips.push({
      id: 'clip-from-x',
      startMs: 0,
      endMs: 3000,
      src: '/uploads/generated.mp4',
      jobId: 'job-1',
    });
    const updateA = sendUpdate(docA, aDoc, lastA);
    const bDoc = deepClone(base);
    (bDoc.outputs[0] as VideoOutput).tracks[0].clips.push({
      id: 'clip-from-y',
      startMs: 2000,
      endMs: 5000,
      src: '/uploads/generated.mp4',
      jobId: 'job-1',
    });
    const updateB = sendUpdate(docB, bDoc, lastB);

    Y.applyUpdate(docB, updateA);
    Y.applyUpdate(docA, updateB);

    const mergedA = rebuildDocFromY(docA.getMap(Y_DOC))!;
    const mergedB = rebuildDocFromY(docB.getMap(Y_DOC))!;
    // Yjs keeps both concurrent inserts — that is the duplicate being fixed.
    expect((mergedA.outputs[0] as VideoOutput).tracks[0].clips).toHaveLength(2);
    expect((mergedB.outputs[0] as VideoOutput).tracks[0].clips).toHaveLength(2);

    const storeA = createDesignerStore();
    const storeB = createDesignerStore();
    storeA.getState().loadDesign(deepClone(base), 'design-a', 'A');
    storeB.getState().loadDesign(deepClone(base), 'design-a', 'A');
    applyRemoteDoc(storeA, mergedA);
    applyRemoteDoc(storeB, mergedB);

    const clipsA = (storeA.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    const clipsB = (storeB.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(clipsA).toHaveLength(1);
    expect(clipsB).toHaveLength(1);
    expect(clipsA[0].jobId).toBe('job-1');
    expect(clipsA[0].id).toBe(clipsB[0].id);
  });

  it('clears the job id on split, duplicate and paste copies so dedupe keeps them', () => {
    const loadJobClip = () => {
      const store = createDesignerStore();
      const doc = makeVideoDoc();
      const track = (doc.outputs[0] as VideoOutput).tracks[0];
      track.clips = [{ ...track.clips[0], jobId: 'job-1' }];
      store.getState().loadDesign(doc, 'job-copy', 'Job copy');
      return store;
    };
    const clipsOf = (store: ReturnType<typeof createDesignerStore>) =>
      (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;

    const split = loadJobClip();
    split.getState().splitClip(0, 'track-1', 'clip-a', 2500);
    applyRemoteDoc(split, deepClone(split.getState().doc));
    expect(clipsOf(split)).toHaveLength(2);
    expect(clipsOf(split).filter((clip) => clip.jobId === 'job-1')).toHaveLength(1);

    const duplicate = loadJobClip();
    duplicate.getState().duplicateClip(0, 'track-1', 'clip-a');
    applyRemoteDoc(duplicate, deepClone(duplicate.getState().doc));
    expect(clipsOf(duplicate)).toHaveLength(2);
    expect(clipsOf(duplicate).filter((clip) => clip.jobId === 'job-1')).toHaveLength(1);

    const paste = loadJobClip();
    paste.getState().setSelectedClip({ outputIndex: 0, trackId: 'track-1', clipId: 'clip-a' });
    paste.getState().copySelectedClips();
    paste.getState().pasteClips(8000);
    applyRemoteDoc(paste, deepClone(paste.getState().doc));
    expect(clipsOf(paste)).toHaveLength(2);
    expect(clipsOf(paste).filter((clip) => clip.jobId === 'job-1')).toHaveLength(1);
  });

  it('leaves clips without a job id and different jobs untouched', () => {
    const store = createDesignerStore();
    const doc = makeVideoDoc();
    const track = (doc.outputs[0] as VideoOutput).tracks[0];
    track.clips[0].jobId = 'job-1';
    track.clips[1].jobId = 'job-1';
    track.clips.push({ id: 'clip-c', startMs: 10000, endMs: 12000 });
    (doc.outputs[0] as VideoOutput).tracks.push({
      id: 'track-2',
      type: 'video',
      clips: [{ id: 'clip-d', startMs: 0, endMs: 1000, jobId: 'job-2' }],
    });

    applyRemoteDoc(store, doc);

    const output = store.getState().doc.outputs[0] as VideoOutput;
    expect(output.tracks[0].clips.map((clip) => clip.id)).toEqual(['clip-a', 'clip-c']);
    expect(output.tracks[1].clips.map((clip) => clip.id)).toEqual(['clip-d']);
  });
});
