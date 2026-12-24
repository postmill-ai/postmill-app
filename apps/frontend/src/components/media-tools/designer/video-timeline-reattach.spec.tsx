import React, { act } from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';
import { timelineTargetSourceFields, type TimelineDesignTarget } from './timeline-job-reattach';
import { applyRemoteDoc } from './collaboration';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-a' }),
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
  useFetch: () => fetchMock,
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

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
});

const okJson = (body: unknown) =>
  ({ ok: true, status: 200, json: async () => body }) as Response;

const deferred = () => {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const makeStore = () => {
  const store = createDesignerStore(400, 300);
  store.getState().setMode('video');
  const output = store.getState().doc.outputs[0] as VideoOutput;
  const trackId = output.tracks[0].id;
  store.getState().addClip(0, trackId, {
    id: 'clip-1',
    startMs: 0,
    endMs: 4000,
    src: '/old.mp4',
  } as VideoClip);
  store.getState().loadDesign(store.getState().doc, 'design-a', 'A');
  return {
    store,
    target: {
      kind: 'clip' as const,
      outputIndex: 0,
      trackId,
      clipId: 'clip-1',
      ...timelineTargetSourceFields({ src: '/old.mp4' }),
    },
  };
};

const clipSrc = (store: ReturnType<typeof createDesignerStore>) => {
  const output = store.getState().doc.outputs[0] as VideoOutput;
  return output.tracks.flatMap((track) => track.clips).find((clip) => clip.id === 'clip-1')?.src;
};

/**
 * Serve the design-scoped job list and gate the job poll so the test can edit
 * (or switch) the document before the artifact lands.
 */
const mockReattachFetch = (target: TimelineDesignTarget, gate: ReturnType<typeof deferred>) => {
  fetchMock.mockImplementation((url: string) => {
    if (url.startsWith('/dashboard/media-jobs')) {
      const parsed = new URL(url, 'http://localhost');
      const designId = parsed.searchParams.get('designId');
      const status = parsed.searchParams.get('status');
      const jobs =
        designId === 'design-a' && status === 'pending'
          ? [
              {
                id: 'job-1',
                operation: 'video-upscale',
                status: 'pending',
                designId: 'design-a',
                designTarget: target,
                createdAt: '2026-12-12T09:00:00.000Z',
              },
            ]
          : [];
      return Promise.resolve(okJson({ jobs }));
    }
    if (url === '/media/jobs/job-1') return gate.promise;
    return Promise.resolve(okJson({}));
  });
};

const mockInsertReattachFetch = (gate: ReturnType<typeof deferred>) => {
  fetchMock.mockImplementation((url: string) => {
    if (url.startsWith('/dashboard/media-jobs')) {
      const parsed = new URL(url, 'http://localhost');
      const designId = parsed.searchParams.get('designId');
      const status = parsed.searchParams.get('status');
      const jobs =
        designId === 'design-a' && status === 'pending'
          ? [
              {
                id: 'job-1',
                operation: 'video',
                status: 'pending',
                designId: 'design-a',
                createdAt: '2026-12-12T09:00:00.000Z',
              },
            ]
          : [];
      return Promise.resolve(okJson({ jobs }));
    }
    if (url === '/media/jobs/job-1') return gate.promise;
    return Promise.resolve(okJson({}));
  });
};

const makeInsertStore = () => {
  const store = createDesignerStore(400, 300);
  store.getState().setMode('video');
  store.getState().loadDesign(store.getState().doc, 'design-a', 'A');
  return store;
};

const allClips = (store: ReturnType<typeof createDesignerStore>) =>
  (store.getState().doc.outputs[0] as VideoOutput).tracks.flatMap((track) => track.clips);

describe('VideoTimeline timeline job re-attach', () => {
  it('resumes a pending target job into its original clip', async () => {
    const { store, target } = makeStore();
    const gate = deferred();
    mockReattachFetch(target, gate);

    render(<VideoTimeline store={store} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('designId=design-a')
    ));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/media/jobs/job-1'));

    await act(async () => {
      gate.resolve(okJson({ status: 'completed', artifactUrl: '/upscaled.mp4' }));
    });

    await waitFor(() => expect(clipSrc(store)).toBe('/upscaled.mp4'));
  });

  it('does not overwrite media the user replaced while the job was resumed', async () => {
    const { store, target } = makeStore();
    const gate = deferred();
    mockReattachFetch(target, gate);

    render(<VideoTimeline store={store} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/media/jobs/job-1'));

    act(() => {
      const current = store.getState();
      current.updateClipSilent(0, target.trackId, target.clipId, { src: '/replaced.mp4' });
      current.pushHistory();
    });

    await act(async () => {
      gate.resolve(okJson({ status: 'completed', artifactUrl: '/upscaled.mp4' }));
    });

    await waitFor(() => expect(clipSrc(store)).toBe('/replaced.mp4'));
  });

  it('does not overwrite media replaced before the design is remounted', async () => {
    const { store, target } = makeStore();
    const gate = deferred();
    mockReattachFetch(target, gate);

    act(() => {
      const current = store.getState();
      current.updateClipSilent(0, target.trackId, target.clipId, { src: '/replaced.mp4' });
      current.pushHistory();
    });

    render(<VideoTimeline store={store} />);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/dashboard/media-jobs'))
      ).toHaveLength(2)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      gate.resolve(okJson({ status: 'completed', artifactUrl: '/upscaled.mp4' }));
      await Promise.resolve();
    });

    expect(fetchMock).not.toHaveBeenCalledWith('/media/jobs/job-1');
    expect(clipSrc(store)).toBe('/replaced.mp4');
  });

  it('does not adopt a target job with no recorded source identity', async () => {
    const { store, target } = makeStore();
    const gate = deferred();
    mockReattachFetch(
      {
        kind: target.kind,
        outputIndex: target.outputIndex,
        trackId: target.trackId,
        clipId: target.clipId,
      },
      gate
    );

    render(<VideoTimeline store={store} />);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/dashboard/media-jobs'))
      ).toHaveLength(2)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      gate.resolve(okJson({ status: 'completed', artifactUrl: '/upscaled.mp4' }));
      await Promise.resolve();
    });

    expect(fetchMock).not.toHaveBeenCalledWith('/media/jobs/job-1');
    expect(clipSrc(store)).toBe('/old.mp4');
  });

  it('does not mutate a design opened after the job was resumed', async () => {
    const { store, target } = makeStore();
    const gate = deferred();
    mockReattachFetch(target, gate);

    render(<VideoTimeline store={store} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/media/jobs/job-1'));

    act(() => {
      store.getState().loadDesign(store.getState().doc, 'design-b', 'B');
    });

    await act(async () => {
      gate.resolve(okJson({ status: 'completed', artifactUrl: '/upscaled.mp4' }));
    });

    await waitFor(() => expect(store.getState().designId).toBe('design-b'));
    expect(clipSrc(store)).toBe('/old.mp4');
  });
});

describe('VideoTimeline generated clip job idempotency', () => {
  it('ends with one clip when two timelines on the same design re-attach the same job', async () => {
    const first = makeInsertStore();
    const second = makeInsertStore();
    const gate = deferred();
    mockInsertReattachFetch(gate);

    render(<VideoTimeline store={first} />);
    render(<VideoTimeline store={second} />);

    // Both sessions adopted the design-scoped job and are polling it.
    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([url]) => url === '/media/jobs/job-1')).toHaveLength(2)
    );

    await act(async () => {
      gate.resolve(okJson({
        status: 'completed',
        artifactUrl: '/uploads/generated.mp4',
        metadata: { durationMs: 3000, dimensions: { width: 640, height: 360 } },
      }));
    });

    await waitFor(() => {
      expect(allClips(first)).toHaveLength(1);
      expect(allClips(second)).toHaveLength(1);
    });
    expect(allClips(first)[0].jobId).toBe('job-1');
    expect(allClips(second)[0].jobId).toBe('job-1');

    // The peer docs merge through Yjs with both inserts present. Applying the
    // merged doc must leave each session with a single clip for the job.
    const merged = JSON.parse(JSON.stringify(first.getState().doc));
    const mergedOutput = merged.outputs[0] as VideoOutput;
    const secondOutput = second.getState().doc.outputs[0] as VideoOutput;
    for (const track of secondOutput.tracks) {
      const target = mergedOutput.tracks.find((candidate) => candidate.id === track.id);
      if (target) target.clips.push(...track.clips);
      else mergedOutput.tracks.push(track);
    }

    act(() => {
      applyRemoteDoc(first, merged);
      applyRemoteDoc(second, merged);
    });

    expect(allClips(first)).toHaveLength(1);
    expect(allClips(second)).toHaveLength(1);
    expect(allClips(first)[0].id).toBe(allClips(second)[0].id);
  });
});
