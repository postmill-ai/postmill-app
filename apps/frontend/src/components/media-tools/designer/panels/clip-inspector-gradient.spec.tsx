import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClipInspector } from './clip-inspector';
import { createDesignerStore, type VideoOutput, type VideoTrack } from '../designer.store';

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
  useMediaPicker: () => ({ open: vi.fn(), close: vi.fn(), element: null }),
}));

afterEach(cleanup);

const gradient = {
  type: 'linear' as const,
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
