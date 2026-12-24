import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, renderHook, act } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const fetchMock = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

import { useGenerate } from './use-generate';
import { useReplicateStore } from './replicate.store';

const ok = (body: unknown) => ({ ok: true, json: async () => body }) as Response;

const MODEL = {
  id: 'black-forest-labs/flux-dev',
  name: 'Flux Dev',
  coverImageUrl: null as null,
  warm: true,
  versionId: 'v1',
  inputSchema: {
    required: ['prompt'],
    properties: { prompt: { type: 'string', title: 'Prompt' } },
  },
};


const Harness = () => {
  const generate = useGenerate();
  return (
    <button type="button" onClick={() => generate()}>
      Generate
    </button>
  );
};

beforeEach(() => {
  useReplicateStore.getState().reset();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(ok({ jobId: 'job-1' }));
  useReplicateStore.setState({
    selectedCategory: 'video-background',
    selectedModel: {
      id: 'acme/sdxl',
      name: 'SDXL',
      coverImageUrl: null,
      warm: true,
      versionId: 'v1',
      inputSchema: {
        required: ['prompt'],
        properties: { prompt: { type: 'string', title: 'Prompt' } },
      },
    },
    formInput: { prompt: 'remove the background' },
    saveFolderId: null,
  });
});

afterEach(() => {
  cleanup();
  useReplicateStore.getState().reset();
});

describe('useGenerate routing', () => {
  it('routes Video Background to the async video operation', async () => {
    // The allowlist defines video-background as a video/async category. The
    // hardcoded Async list omitted it, so the run failed with "Unknown category".
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/media/replicate/run/async');
    expect(JSON.parse((init as RequestInit).body as string).operation).toBe('video');
    expect(useReplicateStore.getState().error).toBeNull();
  });
});

describe('useGenerate timed-out STT polling', () => {
  it('KAN-2579: keeps a pending STT sync run polling as a text result', async () => {
    fetchMock.mockResolvedValue(
      ok({ status: 'pending', kind: 'text', jobId: 'job-stt' })
    );
    useReplicateStore.setState({
      selectedCategory: 'stt',
      selectedModel: {
        id: 'openai/whisper',
        name: 'Whisper',
        coverImageUrl: null,
        warm: false,
        versionId: 'v1',
        inputSchema: {
          required: ['audio'],
          properties: { audio: { type: 'string', title: 'Audio' } },
        },
      },
      formInput: { audio: 'https://example.com/a.mp3' },
      saveFolderId: null,
    });

    const { result } = renderHook(() => useGenerate());
    await act(async () => {
      await result.current();
    });

    const state = useReplicateStore.getState();
    expect(state.runState).toBe('running');
    expect(state.result).toEqual({
      kind: 'text',
      urls: [],
      jobId: 'job-stt',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/media/replicate/run/sync');
    expect(JSON.parse((init as RequestInit).body as string).operation).toBe('stt');
  });
});

describe('useGenerate selection changes', () => {
  it('KAN-2687: ignores a run response when the model selection changed in flight', async () => {
    let resolveFetch!: (value: Response) => void;
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      })
    );
    const { result } = renderHook(() => useGenerate());
    let pending!: Promise<void>;
    act(() => {
      pending = result.current();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    act(() => {
      useReplicateStore.getState().setSelectedModel({
        id: 'other/model',
        name: 'Other Model',
        coverImageUrl: null,
        warm: false,
        versionId: 'v1',
        inputSchema: {
          required: ['prompt'],
          properties: { prompt: { type: 'string', title: 'Prompt' } },
        },
      });
    });

    await act(async () => {
      resolveFetch(ok({ status: 'pending', jobId: 'job-old' }));
      await pending;
    });

    const state = useReplicateStore.getState();
    expect(state.selectedModel?.id).toBe('other/model');
    expect(state.runState).toBe('idle');
    expect(state.result).toBeNull();
  });
});

describe('useGenerate overlapping attempts', () => {
  const deferredFetch = () => {
    const resolvers: Array<(value: Response) => void> = [];
    const rejecters: Array<(reason?: unknown) => void> = [];
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve, reject) => {
          resolvers.push(resolve);
          rejecters.push(reject);
        })
    );
    return { resolvers, rejecters };
  };

  it('ignores an older same-model success after a newer attempt already resolved', async () => {
    const { resolvers } = deferredFetch();
    const { result } = renderHook(() => useGenerate());
    let first!: Promise<void>;
    let second!: Promise<void>;

    act(() => {
      first = result.current();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => {
      second = result.current();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolvers[1](
        ok({ status: 'succeeded', jobId: 'job-new', kind: 'image', urls: ['/new.png'] })
      );
      await second;
    });
    expect(useReplicateStore.getState().result).toMatchObject({ jobId: 'job-new' });
    expect(useReplicateStore.getState().runState).toBe('success');

    await act(async () => {
      resolvers[0](
        ok({ status: 'succeeded', jobId: 'job-old', kind: 'image', urls: ['/old.png'] })
      );
      await first;
    });

    expect(useReplicateStore.getState().result).toMatchObject({ jobId: 'job-new' });
    expect(useReplicateStore.getState().runState).toBe('success');
  });

  it('ignores an older same-model success while a newer attempt is still pending', async () => {
    const { resolvers } = deferredFetch();
    const { result } = renderHook(() => useGenerate());
    let first!: Promise<void>;
    let second!: Promise<void>;

    act(() => {
      first = result.current();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => {
      second = result.current();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolvers[0](
        ok({ status: 'succeeded', jobId: 'job-old', kind: 'image', urls: ['/old.png'] })
      );
      await first;
    });

    expect(useReplicateStore.getState().result).toBeNull();
    expect(useReplicateStore.getState().runState).toBe('running');

    await act(async () => {
      resolvers[1](
        ok({ status: 'succeeded', jobId: 'job-new', kind: 'image', urls: ['/new.png'] })
      );
      await second;
    });
    expect(useReplicateStore.getState().result).toMatchObject({ jobId: 'job-new' });
    expect(useReplicateStore.getState().runState).toBe('success');
  });

  it('ignores an older same-model failure after a newer attempt starts', async () => {
    const { resolvers, rejecters } = deferredFetch();
    const { result } = renderHook(() => useGenerate());
    let first!: Promise<void>;
    let second!: Promise<void>;

    act(() => {
      first = result.current();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => {
      second = result.current();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    await act(async () => {
      rejecters[0](new Error('old failure'));
      await first;
    });
    expect(useReplicateStore.getState().error).toBeNull();
    expect(useReplicateStore.getState().runState).toBe('running');

    await act(async () => {
      resolvers[1](
        ok({ status: 'succeeded', jobId: 'job-new', kind: 'image', urls: ['/new.png'] })
      );
      await second;
    });
    expect(useReplicateStore.getState().result).toMatchObject({ jobId: 'job-new' });
    expect(useReplicateStore.getState().runState).toBe('success');
    expect(useReplicateStore.getState().error).toBeNull();
  });
});

describe('useGenerate budget refusal', () => {
  it('maps a 429 BudgetExceeded body to translated budget copy, not the raw code', async () => {
    fetchMock.mockResolvedValue({
      status: 429,
      ok: false,
      json: async () => ({
        statusCode: 429,
        error: 'BudgetExceeded',
        message: 'org_budget_exceeded',
      }),
    });

    const { result } = renderHook(() => useGenerate());
    await act(async () => {
      await result.current();
    });

    const state = useReplicateStore.getState();
    expect(state.runState).toBe('error');
    expect(state.budgetExceeded).toBe(true);
    expect(state.error).toBe(
      'AI budget exceeded — contact your admin to increase limits.'
    );
    expect(state.error).not.toContain('org_budget_exceeded');
  });

  it('keeps a genuine 429 rate-limit failure as the server message', async () => {
    fetchMock.mockResolvedValue({
      status: 429,
      ok: false,
      json: async () => ({
        statusCode: 429,
        error: 'Too Many Requests',
        message: 'Slow down',
      }),
    });

    const { result } = renderHook(() => useGenerate());
    await act(async () => {
      await result.current();
    });

    const state = useReplicateStore.getState();
    expect(state.budgetExceeded).toBe(false);
    expect(state.error).toBe('Too Many Requests');
  });

  it('clears budget guidance when a later attempt fails missing-field validation', async () => {
    fetchMock.mockResolvedValue({
      status: 429,
      ok: false,
      json: async () => ({
        statusCode: 429,
        error: 'BudgetExceeded',
        message: 'org_budget_exceeded',
      }),
    });

    const { result } = renderHook(() => useGenerate());
    await act(async () => {
      await result.current();
    });
    expect(useReplicateStore.getState().budgetExceeded).toBe(true);

    act(() => {
      useReplicateStore.setState({ formInput: {} });
    });
    await act(async () => {
      await result.current();
    });

    const state = useReplicateStore.getState();
    expect(state.runState).toBe('error');
    expect(state.budgetExceeded).toBe(false);
    expect(state.error).toBe('Missing required fields: {{fields}}');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('clears budget guidance when a later attempt fails model input validation', async () => {
    fetchMock.mockResolvedValue({
      status: 429,
      ok: false,
      json: async () => ({
        statusCode: 429,
        error: 'BudgetExceeded',
        message: 'org_budget_exceeded',
      }),
    });
    useReplicateStore.setState({
      selectedModel: {
        id: 'minimax/video-01',
        name: 'Video-01',
        coverImageUrl: null,
        warm: true,
        versionId: 'v1',
        inputSchema: {
          required: ['prompt'],
          properties: { prompt: { type: 'string', title: 'Prompt' } },
        },
      },
    });

    const { result } = renderHook(() => useGenerate());
    await act(async () => {
      await result.current();
    });
    expect(useReplicateStore.getState().budgetExceeded).toBe(true);

    act(() => {
      useReplicateStore.setState({ formInput: { prompt: 'animate', duration: 6 } });
    });
    await act(async () => {
      await result.current();
    });

    const state = useReplicateStore.getState();
    expect(state.runState).toBe('error');
    expect(state.budgetExceeded).toBe(false);
    expect(state.error).toMatch(/fixed duration/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
