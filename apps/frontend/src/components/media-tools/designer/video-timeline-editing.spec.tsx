import type { DesignerOutput } from './designer.store';
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDesignerStore, type VideoOutput } from './designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-media-tools-status', () => ({
  useMediaToolsStatus: () => ({
    status: undefined as undefined,
    isLoading: false,
    operationAvailable: () => true,
    toolAvailable: () => true,
    tool: (): undefined => undefined,
  }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn(), closeById: vi.fn(), closeCurrent: vi.fn() }),
  usePromptModal: () => ({ open: vi.fn() }),
  useHasOpenModals: () => false,
}));

vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: () => ({ open: vi.fn(), element: null as null }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

class MockAudioContext {
  createGain() {
    return { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } };
  }
  createBufferSource() {
    return { connect: vi.fn(), start: vi.fn(), stop: vi.fn() };
  }
  createMediaElementSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }
  get destination() {
    return {};
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
}

let VideoTimeline: (typeof import('./video-timeline'))['VideoTimeline'];

beforeAll(async () => {
  vi.stubGlobal('AudioContext', MockAudioContext);
  ({ VideoTimeline } = await import('./video-timeline'));
});

afterEach(cleanup);

const renderSelectedClip = () => {
  const store = createDesignerStore(1080, 1080);
  store.getState().setMode('video');
  const output = store.getState().doc.outputs[0] as VideoOutput;
  const trackId = output.tracks[0].id;
  store.getState().addClip(0, trackId, {
    id: 'clip-1', startMs: 0, endMs: 1000, src: '/image.png',
    x: 0, y: 0, width: 100, height: 100,
  });
  store.getState().setSelectedClip({ outputIndex: 0, trackId, clipId: 'clip-1' });
  store.getState().setSelectedClips([{ trackId, clipId: 'clip-1' }]);
  render(<VideoTimeline store={store} />);
  const expand = screen.queryByRole('button', { name: 'Expand timeline' });
  if (expand) fireEvent.click(expand);
  return { store, trackId };
};

const clips = (store: ReturnType<typeof createDesignerStore>, trackId: string) =>
  (store.getState().doc.outputs[0] as VideoOutput).tracks
    .find((track) => track.id === trackId)!.clips;

describe('VideoTimeline editing keyboard guards', () => {
  it('ignores timeline commands from inputs, selects, textareas, and contenteditable descendants', () => {
    const { store, trackId } = renderSelectedClip();
    const timeline = screen.getByRole('toolbar', { name: 'Video timeline' });
    const start = screen.getByRole('spinbutton', { name: 'Start (s)' });
    const textarea = document.createElement('textarea');
    const select = document.createElement('select');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const editableChild = document.createElement('span');
    editable.appendChild(editableChild);
    timeline.append(textarea, select, editable);

    for (const target of [start, textarea, select, editableChild]) {
      fireEvent.keyDown(target, { key: 'Backspace' });
      expect(clips(store, trackId), `${target.tagName} Backspace`).toHaveLength(1);
      fireEvent.keyDown(target, { key: 'Delete', shiftKey: true });
      expect(clips(store, trackId), `${target.tagName} Delete`).toHaveLength(1);
      fireEvent.keyDown(target, { key: 'm' });
      expect(clips(store, trackId), `${target.tagName} marker`).toHaveLength(1);
      expect((store.getState().doc.outputs[0] as VideoOutput).markers).toBeUndefined();
    }
  });

  it('still deletes the selected clip from the timeline itself', () => {
    const { store, trackId } = renderSelectedClip();
    fireEvent.keyDown(screen.getByRole('toolbar', { name: 'Video timeline' }), { key: 'Delete' });
    expect(clips(store, trackId)).toHaveLength(0);
  });
});
