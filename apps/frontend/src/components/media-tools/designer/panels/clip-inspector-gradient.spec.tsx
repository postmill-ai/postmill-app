import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClipInspector } from './clip-inspector';
import { createDesignerStore, type VideoOutput, type VideoTrack } from '../designer.store';
import type { DesignerGradient } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(vars[name]))
        : fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-media-tools-status', () => ({
  useMediaToolsStatus: () => ({ operationAvailable: () => false }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn() }),
}));
vi.mock('../../use-media-picker', () => ({
  useMediaPicker: () => ({ open: vi.fn(), close: vi.fn(), element: null as null }),
}));
vi.mock('./font-family-picker', () => ({ FontFamilyPicker: (): null => null }));

afterEach(cleanup);

const gradient: DesignerGradient = {
  type: 'linear',
  angle: 0,
  stops: [
    { offset: 0, color: '#112233' },
    { offset: 1, color: '#FFFFFF' },
  ],
};

const clip = (id: string, over = {}) => ({ id, startMs: 0, endMs: 1000, ...over });
const track = (
  id: string,
  type: VideoTrack['type'],
  over: Partial<VideoTrack> = {}
): VideoTrack => ({ id, type, clips: [clip(`${id}-clip`)], ...over });

const makeStore = () => {
  const store = createDesignerStore();
  store.getState().loadDesign(
    {
      version: 14,
      mode: 'video',
      outputs: [
        {
          id: 'output',
          formatId: 'square',
          name: 'Square',
          width: 500,
          height: 500,
          fps: 30,
          durationMs: 10000,
          tracks: [
            track('shape', 'shape', {
              clips: [clip('shape-clip', { fillGradient: gradient })],
            }),
          ],
        },
      ],
    },
    'design',
    'Gradient history'
  );
  return store;
};

describe('ClipInspector gradient history', () => {
  it('writes a stop drag silently and commits one history entry on release', () => {
    const store = makeStore();
    const before = store.getState().doc;
    const historyBefore = store.getState().history.length;
    render(<ClipInspector store={store} outputIndex={0} trackId="shape" clipId="shape-clip" />);

    const stop = screen.getByRole('button', { name: 'Gradient stop 1' });
    act(() => {
      fireEvent.pointerDown(stop, { pointerId: 1, clientX: 10 });
      fireEvent.pointerMove(stop, { pointerId: 1, clientX: 20 });
      fireEvent.pointerMove(stop, { pointerId: 1, clientX: 30 });
    });
    expect(store.getState().history.length).toBe(historyBefore);

    act(() => {
      fireEvent.pointerUp(stop, { pointerId: 1 });
    });
    expect(store.getState().history.length).toBe(historyBefore + 1);

    act(() => store.getState().undo());
    expect(store.getState().doc).toBe(before);
  });

  it('commits an added stop as one history entry', () => {
    const store = makeStore();
    const historyBefore = store.getState().history.length;
    render(<ClipInspector store={store} outputIndex={0} trackId="shape" clipId="shape-clip" />);

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Add stop' }));
    });

    expect(store.getState().history.length).toBe(historyBefore + 1);
    expect((store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips[0].fillGradient?.stops)
      .toHaveLength(3);
  });
});

const makeFrozenStore = (frozen: boolean) => {
  const store = createDesignerStore(400, 300);
  store.getState().loadDesign(
    {
      version: 5,
      mode: 'video',
      outputs: [
        {
          id: 'out-video',
          width: 400,
          height: 300,
          durationMs: 1000,
          fps: 30,
          tracks: [
            {
              id: 'track-shape',
              type: 'shape',
              clips: [
                {
                  id: 'clip-shape',
                  startMs: 0,
                  endMs: 1000,
                  shape: 'rect',
                  x: 50,
                  y: 50,
                  width: 100,
                  height: 80,
                  fill: '#112233',
                  fillGradient: gradient,
                },
              ],
            },
          ],
        },
      ],
    } as any,
    'clip-gradient',
    'Clip gradient'
  );
  if (frozen) store.getState().setOutputFrozen(0, true);
  return store;
};

const currentClip = (store: ReturnType<typeof makeFrozenStore>) =>
  (store.getState().doc.outputs[0] as any).tracks[0].clips[0];

const renderInspector = (store: ReturnType<typeof makeFrozenStore>) =>
  render(<ClipInspector store={store} outputIndex={0} trackId="track-shape" clipId="clip-shape" />);

describe('ClipInspector gradient history on a frozen video output', () => {
  it('does not push history when adding a stop is rejected', () => {
    const store = makeFrozenStore(true);
    const doc = store.getState().doc;
    const historyIndex = store.getState().historyIndex;
    renderInspector(store);

    fireEvent.click(screen.getByRole('button', { name: 'Add stop' }));

    expect(store.getState().doc).toBe(doc);
    expect(currentClip(store).fillGradient.stops).toHaveLength(2);
    expect(store.getState().historyIndex).toBe(historyIndex);
  });

  it('does not push history when a stop drag is rejected', () => {
    const store = makeFrozenStore(true);
    const doc = store.getState().doc;
    const historyIndex = store.getState().historyIndex;
    renderInspector(store);

    const strip = screen.getByTestId('gradient-editor').firstElementChild as HTMLElement;
    strip.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 200, height: 40, right: 200, bottom: 40, x: 0, y: 0 }) as DOMRect;
    const stop = screen.getByRole('button', { name: 'Gradient stop 1' });
    fireEvent.pointerDown(stop, { pointerId: 1, clientX: 10 });
    fireEvent(
      stop,
      new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 120 })
    );
    fireEvent.pointerUp(stop, { pointerId: 1 });

    expect(store.getState().doc).toBe(doc);
    expect(currentClip(store).fillGradient.stops.map((s: any) => s.offset)).toEqual([0, 1]);
    expect(store.getState().historyIndex).toBe(historyIndex);
  });

  it('does not push history when the angle slider is rejected', () => {
    const store = makeFrozenStore(true);
    const doc = store.getState().doc;
    const historyIndex = store.getState().historyIndex;
    renderInspector(store);

    const angle = screen.getByRole('slider', { name: 'Angle' });
    fireEvent.change(angle, { target: { value: '45' } });
    fireEvent.pointerUp(angle);

    expect(store.getState().doc).toBe(doc);
    expect(currentClip(store).fillGradient.angle).toBe(0);
    expect(store.getState().historyIndex).toBe(historyIndex);
  });
});

describe('ClipInspector gradient history on an editable video output', () => {
  it('commits adding a stop once, and one Undo reverts it', () => {
    const store = makeFrozenStore(false);
    const historyIndex = store.getState().historyIndex;
    renderInspector(store);

    fireEvent.click(screen.getByRole('button', { name: 'Add stop' }));
    expect(currentClip(store).fillGradient.stops).toHaveLength(3);
    expect(store.getState().historyIndex).toBe(historyIndex + 1);

    store.getState().undo();
    expect(currentClip(store).fillGradient.stops).toHaveLength(2);
    expect(store.getState().historyIndex).toBe(historyIndex);
  });
});
