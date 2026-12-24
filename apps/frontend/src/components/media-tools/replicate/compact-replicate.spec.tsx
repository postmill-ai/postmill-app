import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { SWRConfig } from 'swr';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (key: string, fallback: string, vars?: Record<string, unknown>) => {
      if (key === 'transcript_unavailable') return 'Transcript unavailable (translated)';
      return vars ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : fallback;
    },
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: () => ({ open: vi.fn(), element: null as null }),
}));

const fetchMock = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

import { CompactReplicate } from './compact-replicate';
import { useReplicateStore } from './replicate.store';

const ok = (body: unknown) => ({ ok: true, json: async () => body }) as Response;
const notOk = (body: unknown) =>
  ({
    ok: false,
    status: 400,
    json: async () => body,
    clone() {
      return this;
    },
  }) as Response;

const CATEGORIES = [
  { key: 'text-to-image', medium: 'image', label: 'Text to Image', execution: 'sync' },
  { key: 'text-to-video', medium: 'video', label: 'Text to Video', execution: 'async' },
  { key: 'stt', medium: 'audio', label: 'Speech to Text', execution: 'sync' },
  { key: 'meme', medium: 'image', label: 'Meme', execution: 'local' },
];

const MODELS = [
  {
    id: 'acme/sdxl',
    name: 'SDXL',
    description: '',
    coverImageUrl: null as null,
    runCount: 5,
    warm: true,
    pricing: 'output',
    price: { kind: 'per', usd: 0.01 },
  },
  {
    id: 'google/veo-3.1',
    name: 'Veo 3.1',
    description: '',
    coverImageUrl: null as null,
    runCount: 5,
    warm: true,
    pricing: 'output',
    price: { kind: 'per-video-sec', usd: 0.4 },
  },
  {
    id: 'bytedance/seedance-1-pro',
    name: 'Seedance 1 Pro',
    description: '',
    coverImageUrl: null as null,
    runCount: 5,
    warm: true,
    pricing: 'output',
    price: { kind: 'per-video-sec', usd: 0.4 },
  },
];

const MODEL_DETAIL = {
  id: 'acme/sdxl',
  name: 'SDXL',
  coverImageUrl: null as null,
  warm: true,
  versionId: 'v1',
  inputSchema: {
    required: ['prompt'],
    properties: {
      prompt: { type: 'string', title: 'Prompt' },
      seed: { type: 'integer', title: 'Seed' },
    },
  },
};

// Per-test override for the model detail (prompt_a/prompt_b schemas etc.).
let modelDetail: Omit<typeof MODEL_DETAIL, 'inputSchema'> & {
  inputSchema: {
    required?: string[];
    properties: Record<string, {
      type: string;
      title?: string;
      default?: unknown;
      enum?: unknown[];
      format?: string;
      items?: unknown;
    }>;
  };
} = MODEL_DETAIL;
// Per-test override for the sync run payload.
let syncPayload: unknown = {
  status: 'succeeded',
  kind: 'image',
  urls: ['https://cdn.replicate/out.png'],
};
// Per-test override for the async job poll payload.
let jobPayload: unknown = {
  status: 'completed',
  result: { kind: 'video', urls: ['/uploads/vid.mp4'] },
  error: null,
};

const wrap = (ui: React.ReactElement) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{ui}</SWRConfig>
  );

const callsTo = (path: string) =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes(path));

const pickModel = async (categoryKey: string, modelId = 'acme/sdxl') => {
  fireEvent.change(await screen.findByLabelText('Category'), {
    target: { value: categoryKey },
  });
  const modelSelect = (await screen.findByLabelText('Model')) as HTMLSelectElement;
  fireEvent.change(modelSelect, { target: { value: modelId } });
  await waitFor(() => expect(useReplicateStore.getState().selectedModel?.id).toBe(modelId));
};

beforeEach(() => {
  useReplicateStore.getState().reset();
  modelDetail = MODEL_DETAIL;
  syncPayload = { status: 'succeeded', kind: 'image', urls: ['https://cdn.replicate/out.png'] };
  jobPayload = { status: 'completed', result: { kind: 'video', urls: ['/uploads/vid.mp4'] }, error: null };
  fetchMock.mockReset();
  fetchMock.mockImplementation((url: string) => {
    if (url.includes('/media/replicate/status')) return Promise.resolve(ok({ configured: true }));
    if (url.includes('/media/replicate/categories/')) return Promise.resolve(ok(MODELS));
    if (url.includes('/media/replicate/categories')) return Promise.resolve(ok(CATEGORIES));
    if (url.includes('/media/replicate/models/')) return Promise.resolve(ok(modelDetail));
    if (url.includes('/media/replicate/run/sync')) {
      return Promise.resolve(ok(syncPayload));
    }
    if (url.includes('/media/replicate/run/async')) return Promise.resolve(ok({ jobId: 'j1' }));
    if (url.includes('/media/replicate/jobs/')) {
      return Promise.resolve(ok(jobPayload));
    }
    if (url.includes('/media/replicate/save-url')) {
      return Promise.resolve(ok({ id: 'file-1', path: '/uploads/out.png' }));
    }
    return Promise.resolve(ok({}));
  });
});

afterEach(() => {
  cleanup();
  useReplicateStore.getState().reset();
});

describe('CompactReplicate', () => {
  it('lists only categories for the dialog medium, skipping local tools', async () => {
    wrap(<CompactReplicate operation="image" prompt="a cat" onGenerated={vi.fn()} />);
    const select = (await screen.findByLabelText('Category')) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBeGreaterThan(1));
    const labels = Array.from(select.options).map((o) => o.textContent);
    expect(labels).toContain('Text to Image');
    expect(labels).not.toContain('Text to Video');
    expect(labels).not.toContain('Meme');
  });

  it('hides the schema prompt field (the dialog owns it) and auto-saves sync results', async () => {
    const onGenerated = vi.fn();
    wrap(<CompactReplicate operation="image" prompt="a cat" onGenerated={onGenerated} />);
    await pickModel('text-to-image');

    // DynamicForm renders Advanced fields, but the prompt textarea is hidden.
    expect(screen.queryByText('Prompt')).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    await waitFor(() => expect(callsTo('/media/replicate/run/sync')).toHaveLength(1));
    const [, init] = callsTo('/media/replicate/run/sync')[0];
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.modelId).toBe('acme/sdxl');
    expect(body.operation).toBe('image');
    expect(body.input.prompt).toBe('a cat');

    // Sync results are transient provider URLs — persisted via save-url first.
    await waitFor(() => expect(callsTo('/media/replicate/save-url')).toHaveLength(1));
    const [, saveInit] = callsTo('/media/replicate/save-url')[0];
    expect(JSON.parse((saveInit as RequestInit).body as string).url).toBe(
      'https://cdn.replicate/out.png'
    );
    await waitFor(() =>
      expect(onGenerated).toHaveBeenCalledWith({
        operation: 'image',
        artifactUrl: '/uploads/out.png',
        fileId: 'file-1',
        fileType: 'image',
      })
    );
  });

  it('routes Speech to Text to the stt sync operation and renders the transcript', async () => {
    // Reproduces KAN-1716: the audio dialog used to post operation='audio' to
    // /run/sync (RunSyncDto only accepts image|stt → 400), and the success
    // branch assumed a media URL, so the transcript response threw.
    syncPayload = {
      status: 'succeeded',
      kind: 'text',
      text: 'Hello from the transcription.',
      segments: [{ text: 'Hello from the transcription.', start: 0, end: 2 }],
    };
    const onGenerated = vi.fn();
    wrap(<CompactReplicate operation="audio" prompt="transcribe me" onGenerated={onGenerated} />);
    await pickModel('stt');

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    await waitFor(() => expect(callsTo('/media/replicate/run/sync')).toHaveLength(1));
    const [, init] = callsTo('/media/replicate/run/sync')[0];
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.operation).toBe('stt');

    expect(await screen.findByText('Hello from the transcription.')).toBeTruthy();
    // A transcript is not a media artifact: it is rendered inline, never saved
    // to Files or handed to the host dialog as a timeline clip.
    expect(onGenerated).not.toHaveBeenCalled();
    expect(callsTo('/media/replicate/save-url')).toHaveLength(0);
  });

  it('drops a transcript that resolves after the selection changed', async () => {
    // KAN-1716 review: the clearing effect nulls the transcript when the
    // category/model changes, but the awaited STT response used to call
    // setTranscript unconditionally — painting the previous model's
    // transcript under the new selection (and hiding a billed result).
    let resolveRun!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolveRun = resolve;
    });
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/media/replicate/run/sync')) return pending;
      if (url.includes('/media/replicate/status')) return Promise.resolve(ok({ configured: true }));
      if (url.includes('/media/replicate/categories/')) return Promise.resolve(ok(MODELS));
      if (url.includes('/media/replicate/categories')) return Promise.resolve(ok(CATEGORIES));
      if (url.includes('/media/replicate/models/')) return Promise.resolve(ok(modelDetail));
      return Promise.resolve(ok({}));
    });
    wrap(<CompactReplicate operation="audio" prompt="transcribe me" onGenerated={vi.fn()} />);
    await pickModel('stt');
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(callsTo('/media/replicate/run/sync')).toHaveLength(1));

    // Both pickers are locked while the run is in flight…
    expect((screen.getByLabelText('Category') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText('Model') as HTMLSelectElement).disabled).toBe(true);

    // …and a selection change that escapes the UI (the store is shared) must
    // not let the old run's transcript land under the new selection.
    act(() => {
      useReplicateStore.getState().setSelectedModel({
        ...MODEL_DETAIL,
        id: 'other/transcriber',
        name: 'Other transcriber',
      });
    });
    await waitFor(() =>
      expect(useReplicateStore.getState().selectedModel?.id).toBe('other/transcriber')
    );

    await act(async () => {
      resolveRun(ok({ status: 'succeeded', kind: 'text', text: 'stale transcript' }));
      await pending;
    });

    await waitFor(() => expect(screen.queryByText('stale transcript')).toBeNull());
    expect(screen.queryByText('Transcript')).toBeNull();
  });

  it('KAN-2579: polls a timed-out STT run and renders its transcript text', async () => {
    syncPayload = { status: 'pending', kind: 'text', jobId: 'j-stt' };
    jobPayload = {
      status: 'completed',
      result: {
        kind: 'text',
        urls: [],
        text: 'Slow transcript text',
        segments: [{ text: 'Slow transcript text', start: 0, end: 2 }],
      },
      error: null,
    };
    const onGenerated = vi.fn();
    wrap(<CompactReplicate operation="audio" prompt="transcribe me" onGenerated={onGenerated} />);
    await pickModel('stt');

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    await waitFor(() => expect(callsTo('/media/replicate/run/sync')).toHaveLength(1));
    expect(await screen.findByText('Slow transcript text')).toBeTruthy();
    expect(callsTo('/media/replicate/jobs/j-stt')).toHaveLength(1);
    expect(onGenerated).not.toHaveBeenCalled();
    expect(callsTo('/media/replicate/save-url')).toHaveLength(0);
  });

  it('KAN-2579: keeps a completed timed-out STT transcript visible after job completion', async () => {
    syncPayload = { status: 'pending', kind: 'text', jobId: 'j-stt' };
    jobPayload = {
      status: 'completed',
      result: {
        kind: 'text',
        urls: [],
        text: 'Slow transcript text',
        segments: [{ text: 'Slow transcript text', start: 0, end: 2 }],
      },
      error: null,
    };
    wrap(<CompactReplicate operation="audio" prompt="transcribe me" onGenerated={vi.fn()} />);
    await pickModel('stt');

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    expect(await screen.findByText('Slow transcript text')).toBeTruthy();
    // Flush the post-completion jobId update and its effects: the transcript
    // must persist rather than being cleared by the selection-change effect.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(screen.getByText('Slow transcript text')).toBeTruthy();
    expect(screen.queryByText('No speech was detected.')).toBeNull();
  });

  it('KAN-2579: ignores a timed-out STT transcript when the selection changed while pending', async () => {
    syncPayload = { status: 'pending', kind: 'text', jobId: 'j-stt' };
    let resolveJob!: (value: Response) => void;
    const jobResponse = new Promise<Response>((resolve) => {
      resolveJob = resolve;
    });
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/media/replicate/status')) return Promise.resolve(ok({ configured: true }));
      if (url.includes('/media/replicate/categories/')) return Promise.resolve(ok(MODELS));
      if (url.includes('/media/replicate/categories')) return Promise.resolve(ok(CATEGORIES));
      if (url.includes('/media/replicate/models/')) return Promise.resolve(ok(MODEL_DETAIL));
      if (url.includes('/media/replicate/run/sync')) return Promise.resolve(ok(syncPayload));
      if (url.includes('/media/replicate/jobs/')) return jobResponse;
      return Promise.resolve(ok({}));
    });
    wrap(<CompactReplicate operation="audio" prompt="transcribe me" onGenerated={vi.fn()} />);
    await pickModel('stt');

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(callsTo('/media/replicate/jobs/j-stt')).toHaveLength(1));

    // Selection changes while the server job is still pending.
    act(() => {
      useReplicateStore.getState().setSelectedModel({
        ...MODEL_DETAIL,
        id: 'other/transcriber',
        name: 'Other transcriber',
      });
    });
    await waitFor(() =>
      expect(useReplicateStore.getState().selectedModel?.id).toBe('other/transcriber')
    );

    await act(async () => {
      resolveJob(
        ok({
          status: 'completed',
          result: {
            kind: 'text',
            urls: [],
            text: 'previous model transcript',
          },
          error: null,
        })
      );
    });

    await waitFor(() => expect(callsTo('/media/replicate/jobs/j-stt')).toHaveLength(1));
    expect(screen.queryByText('previous model transcript')).toBeNull();
    expect(screen.queryByText('Transcript')).toBeNull();
  });

  it('KAN-2579: shows an error instead of an empty transcript when the transcript could not be loaded', async () => {
    syncPayload = { status: 'pending', kind: 'text', jobId: 'j-stt' };
    jobPayload = {
      status: 'completed',
      result: { kind: 'text', urls: [] },
      error: 'Transcript could not be loaded. Please try again.',
      errorCode: 'transcript_unavailable',
    };
    const onError = vi.fn();
    wrap(
      <CompactReplicate operation="audio" prompt="transcribe me" onGenerated={vi.fn()} onError={onError} />
    );
    await pickModel('stt');

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain(
        'Transcript unavailable (translated)'
      )
    );
    expect(screen.queryByText('No speech was detected.')).toBeNull();
    expect(onError).toHaveBeenCalledWith('Transcript unavailable (translated)');
    // The form is no longer busy, keeping the Generate retry path available.
    expect((screen.getByRole('button', { name: 'Generate' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('KAN-2579: renders a genuinely empty transcript as no speech detected', async () => {
    syncPayload = { status: 'pending', kind: 'text', jobId: 'j-stt' };
    jobPayload = {
      status: 'completed',
      result: { kind: 'text', urls: [], text: '' },
      error: null,
    };
    wrap(<CompactReplicate operation="audio" prompt="transcribe me" onGenerated={vi.fn()} />);
    await pickModel('stt');

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    expect(await screen.findByText('No speech was detected.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('polls async jobs and hands back file type and media metadata', async () => {
    jobPayload = {
      status: 'completed',
      result: {
        kind: 'video',
        urls: ['/uploads/vid.mp4'],
        fileId: 'file-v',
        fileType: 'video',
        metadata: { dimensions: { width: 720, height: 1280 }, durationMs: 7320 },
      },
      error: null,
    };
    const onGenerated = vi.fn();
    wrap(<CompactReplicate operation="video" prompt="a rocket" onGenerated={onGenerated} />);
    await pickModel('text-to-video');

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    await waitFor(() => expect(callsTo('/media/replicate/run/async')).toHaveLength(1));
    const [, init] = callsTo('/media/replicate/run/async')[0];
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.operation).toBe('video');
    // The server resolves the model version itself; a client-sent versionId
    // selects a whole different model (KAN-1622).
    expect(body).not.toHaveProperty('versionId');

    await waitFor(() =>
      expect(onGenerated).toHaveBeenCalledWith({
        operation: 'video',
        artifactUrl: '/uploads/vid.mp4',
        fileId: 'file-v',
        fileType: 'video',
        metadata: { dimensions: { width: 720, height: 1280 }, durationMs: 7320 },
      })
    );
    expect(callsTo('/media/replicate/save-url')).toHaveLength(0);
  });

  it('surfaces the real server error when the run fails', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/media/replicate/run/sync')) {
        return Promise.resolve(notOk({ error: 'Replicate rate limited' }));
      }
      if (url.includes('/media/replicate/status')) return Promise.resolve(ok({ configured: true }));
      if (url.includes('/media/replicate/categories/')) return Promise.resolve(ok(MODELS));
      if (url.includes('/media/replicate/categories')) return Promise.resolve(ok(CATEGORIES));
      if (url.includes('/media/replicate/models/')) return Promise.resolve(ok(MODEL_DETAIL));
      return Promise.resolve(ok({}));
    });
    const onGenerated = vi.fn();
    const onError = vi.fn();
    wrap(
      <CompactReplicate operation="image" prompt="a cat" onGenerated={onGenerated} onError={onError} />
    );
    await pickModel('text-to-image');
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Replicate rate limited'));
    expect(onError).toHaveBeenCalledWith('Replicate rate limited');
    expect(onGenerated).not.toHaveBeenCalled();
  });

  it('surfaces the storage refusal from the run route and never imports the artifact', async () => {
    const message =
      'You have reached the hosted storage limit for your subscription. Buy a storage add-on, or upgrade your plan.';
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/media/replicate/run/sync')) {
        return Promise.resolve(
          notOk({ statusCode: 402, error: 'Payment Required', message })
        );
      }
      if (url.includes('/media/replicate/status')) return Promise.resolve(ok({ configured: true }));
      if (url.includes('/media/replicate/categories/')) return Promise.resolve(ok(MODELS));
      if (url.includes('/media/replicate/categories')) return Promise.resolve(ok(CATEGORIES));
      if (url.includes('/media/replicate/models/')) return Promise.resolve(ok(MODEL_DETAIL));
      return Promise.resolve(ok({}));
    });
    const onGenerated = vi.fn();
    const onError = vi.fn();
    wrap(
      <CompactReplicate operation="image" prompt="a cat" onGenerated={onGenerated} onError={onError} />
    );
    await pickModel('text-to-image');
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(message));
    expect(onError).toHaveBeenCalledWith(message);
    // The paid prediction was refused before it ran, so there is nothing to import.
    expect(callsTo('/media/replicate/save-url')).toHaveLength(0);
    expect(onGenerated).not.toHaveBeenCalled();
  });

  it('maps a 429 BudgetExceeded envelope to budget copy and a settings link', async () => {
    const budgetResponse = {
      ok: false,
      status: 429,
      clone() {
        return this;
      },
      json: async () => ({
        statusCode: 429,
        error: 'BudgetExceeded',
        message: 'org_budget_exceeded',
      }),
    } as unknown as Response;
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/media/replicate/run/sync')) return Promise.resolve(budgetResponse);
      if (url.includes('/media/replicate/status')) return Promise.resolve(ok({ configured: true }));
      if (url.includes('/media/replicate/categories/')) return Promise.resolve(ok(MODELS));
      if (url.includes('/media/replicate/categories')) return Promise.resolve(ok(CATEGORIES));
      if (url.includes('/media/replicate/models/')) return Promise.resolve(ok(MODEL_DETAIL));
      return Promise.resolve(ok({}));
    });
    const onGenerated = vi.fn();
    const onError = vi.fn();
    wrap(
      <CompactReplicate operation="image" prompt="a cat" onGenerated={onGenerated} onError={onError} />
    );
    await pickModel('text-to-image');
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'AI budget exceeded — contact your admin to increase limits.'
    );
    expect(alert.textContent).not.toContain('org_budget_exceeded');
    expect(screen.getByRole('link', { name: 'Open settings' }).getAttribute('href')).toBe(
      '/settings/ai/llm-providers'
    );
    expect(onError).toHaveBeenCalledWith(
      'AI budget exceeded — contact your admin to increase limits.'
    );
    expect(onGenerated).not.toHaveBeenCalled();
  });

  it('surfaces the real job error when an async run fails', async () => {
    jobPayload = { status: 'failed', result: null, error: 'NSFW content detected' };
    const onGenerated = vi.fn();
    const onError = vi.fn();
    wrap(
      <CompactReplicate operation="video" prompt="a rocket" onGenerated={onGenerated} onError={onError} />
    );
    await pickModel('text-to-video');
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('NSFW content detected')
    );
    expect(onError).toHaveBeenCalledWith('NSFW content detected');
    expect(onGenerated).not.toHaveBeenCalled();
  });

  it('injects the dialog prompt into prompt_a (not prompt_b, not schema defaults) for suffixed schemas', async () => {
    // riffusion-style schema: the prompt is split across prompt_a / prompt_b,
    // both carrying defaults that must not shadow the dialog prompt.
    modelDetail = {
      ...MODEL_DETAIL,
      inputSchema: {
        required: ['prompt_a'],
        properties: {
          prompt_a: { type: 'string', title: 'Prompt A', default: 'funky synth solo' },
          prompt_b: { type: 'string', title: 'Prompt B', default: 'mellow outro' },
          seed: { type: 'integer', title: 'Seed' },
        },
      },
    };
    wrap(<CompactReplicate operation="image" prompt="a cat" onGenerated={vi.fn()} />);
    await pickModel('text-to-image');

    // All prompt-role fields are hidden — they're driven by the dialog.
    expect(screen.queryByText('Prompt A')).toBeNull();
    expect(screen.queryByText('Prompt B')).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(callsTo('/media/replicate/run/sync')).toHaveLength(1));
    const [, init] = callsTo('/media/replicate/run/sync')[0];
    const body = JSON.parse((init as RequestInit).body as string);
    // First prompt-role field in primary order gets the dialog prompt…
    expect(body.input.prompt_a).toBe('a cat');
    // …the rest keep their schema defaults.
    expect(body.input.prompt_b).toBe('mellow outro');
  });

  it('seeds aspect_ratio from the hosting canvas and strips unset optional fields on submit', async () => {
    // kling-style schema: an optional end_image (never touched) and an
    // aspect_ratio the canvas knows better than the schema default.
    modelDetail = {
      ...MODEL_DETAIL,
      inputSchema: {
        required: ['prompt'],
        properties: {
          prompt: { type: 'string', title: 'Prompt' },
          aspect_ratio: {
            type: 'string',
            title: 'Aspect ratio',
            enum: ['16:9', '9:16', '1:1'],
            default: '16:9',
          },
          end_image: { type: 'string', format: 'uri', title: 'End image' },
          mode: { type: 'string', title: 'Mode', enum: ['std', 'pro'], default: 'std' },
        },
      },
    };
    wrap(
      <CompactReplicate operation="video" prompt="a rocket" aspectRatio="9:16" onGenerated={vi.fn()} />
    );
    await pickModel('text-to-video');

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(callsTo('/media/replicate/run/async')).toHaveLength(1));
    const [, init] = callsTo('/media/replicate/run/async')[0];
    const body = JSON.parse((init as RequestInit).body as string);
    // The canvas seed beat the schema's '16:9' default…
    expect(body.input.aspect_ratio).toBe('9:16');
    // …the untouched optional end_image was never sent (kling-v2.1 counted
    // `end_image: ''` as SET and rejected the run)…
    expect('end_image' in body.input).toBe(false);
    // …and with no end image there is nothing to force pro for.
    expect(body.input.mode).toBe('std');
  });

  it("forces mode: 'pro' for a set end_image and never overrides a user-picked aspect_ratio", async () => {
    modelDetail = {
      ...MODEL_DETAIL,
      inputSchema: {
        required: ['prompt'],
        properties: {
          prompt: { type: 'string', title: 'Prompt' },
          aspect_ratio: {
            type: 'string',
            title: 'Aspect ratio',
            enum: ['16:9', '9:16', '1:1'],
            default: '16:9',
          },
          end_image: { type: 'string', format: 'uri', title: 'End image' },
          mode: { type: 'string', title: 'Mode', enum: ['std', 'pro'], default: 'std' },
        },
      },
    };
    wrap(
      <CompactReplicate operation="video" prompt="a rocket" aspectRatio="9:16" onGenerated={vi.fn()} />
    );
    await pickModel('text-to-video');

    // The user changes the seeded aspect in Advanced — later seeding passes
    // must not take it back.
    fireEvent.click(await screen.findByText('Advanced settings'));
    fireEvent.change(await screen.findByDisplayValue('9:16'), { target: { value: '1:1' } });
    // A picked end image (the file field's value shape).
    act(() => {
      useReplicateStore
        .getState()
        .updateFormField('end_image', { fileId: 'f1', url: '/uploads/end.png', type: 'image' });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(callsTo('/media/replicate/run/async')).toHaveLength(1));
    const [, init] = callsTo('/media/replicate/run/async')[0];
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.input.aspect_ratio).toBe('1:1');
    expect(body.input.end_image).toEqual({ fileId: 'f1', url: '/uploads/end.png', type: 'image' });
    expect(body.input.mode).toBe('pro');
  });

  it('submits Veo reference files as an array and keeps reference mode at 16:9 and 8 seconds', async () => {
    modelDetail = {
      ...MODEL_DETAIL,
      id: 'google/veo-3.1',
      name: 'Veo 3.1',
      inputSchema: {
        required: ['prompt'],
        properties: {
          prompt: { type: 'string', title: 'Prompt' },
          aspect_ratio: {
            type: 'string',
            title: 'Aspect ratio',
            enum: ['16:9', '9:16'],
            default: '16:9',
          },
          duration: { type: 'integer', title: 'Duration', enum: [4, 6, 8], default: 6 },
          reference_images: {
            type: 'array',
            title: 'References',
            items: { type: 'string', format: 'uri' },
          },
        },
      },
    };
    wrap(
      <CompactReplicate operation="video" prompt="a rocket" aspectRatio="9:16" onGenerated={vi.fn()} />
    );
    await pickModel('text-to-video', 'google/veo-3.1');

    const references = [
      { fileId: 'f2', url: '/uploads/two.png', type: 'image' as const },
      { fileId: 'f1', url: '/uploads/one.png', type: 'image' as const },
    ];
    act(() => {
      useReplicateStore.getState().updateFormField('reference_images', references);
    });
    await waitFor(() => {
      expect(useReplicateStore.getState().formInput.aspect_ratio).toBe('16:9');
      expect(useReplicateStore.getState().formInput.duration).toBe(8);
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(callsTo('/media/replicate/run/async')).toHaveLength(1));
    const [, init] = callsTo('/media/replicate/run/async')[0];
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.input.reference_images).toEqual(references);
    expect(Array.isArray(body.input.reference_images)).toBe(true);
    expect(body.input.aspect_ratio).toBe('16:9');
    expect(body.input.duration).toBe(8);
  });

  it('uses saved Designer references for Veo in order and hides the duplicate native control', async () => {
    modelDetail = {
      ...MODEL_DETAIL,
      id: 'google/veo-3.1',
      name: 'Veo 3.1',
      inputSchema: {
        required: ['prompt'],
        properties: {
          prompt: { type: 'string', title: 'Prompt' },
          aspect_ratio: { type: 'string', title: 'Aspect ratio', enum: ['16:9', '9:16'], default: '16:9' },
          duration: { type: 'integer', title: 'Duration', enum: [4, 6, 8], default: 6 },
          reference_images: { type: 'array', title: 'References', items: { type: 'string', format: 'uri' } },
        },
      },
    };
    const characterReferences = [
      { fileId: 'char-1', src: '/uploads/char-1.png', name: 'Hero front' },
      { fileId: 'char-2', src: '/uploads/char-2.png', name: 'Hero side' },
    ];
    wrap(
      <CompactReplicate operation="video" prompt="hero in a cafe" aspectRatio="9:16" characterReferences={characterReferences} onGenerated={vi.fn()} />
    );
    await pickModel('text-to-video', 'google/veo-3.1');
    expect(screen.queryByText('References')).toBeNull();
    await waitFor(() => {
      expect(useReplicateStore.getState().formInput.aspect_ratio).toBe('16:9');
      expect(useReplicateStore.getState().formInput.duration).toBe(8);
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(callsTo('/media/replicate/run/async')).toHaveLength(1));
    const [, init] = callsTo('/media/replicate/run/async')[0];
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.input.reference_images).toEqual([
      { fileId: 'char-1', url: '/uploads/char-1.png', type: 'image' },
      { fileId: 'char-2', url: '/uploads/char-2.png', type: 'image' },
    ]);
    expect(body.input.aspect_ratio).toBe('16:9');
    expect(body.input.duration).toBe(8);
  });

  it('rejects invalid model input before submitting a compact run', async () => {
    modelDetail = {
      ...MODEL_DETAIL,
      id: 'bytedance/seedance-1-pro',
      inputSchema: {
        required: ['prompt'],
        properties: {
          prompt: { type: 'string', title: 'Prompt' },
          duration: { type: 'integer', title: 'Duration', default: 6 },
        },
      },
    };
    const onError = vi.fn();
    wrap(
      <CompactReplicate operation="video" prompt="a rocket" onGenerated={vi.fn()} onError={onError} />
    );
    await pickModel('text-to-video', 'bytedance/seedance-1-pro');
    act(() => {
      useReplicateStore.getState().updateFormField('duration', 6);
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'bytedance/seedance-1-pro duration must be 5 or 10 seconds.'
    );
    expect(onError).toHaveBeenCalled();
    expect(callsTo('/media/replicate/run/async')).toHaveLength(0);
  });

  it('notes when the model has no prompt field at all', async () => {
    modelDetail = {
      ...MODEL_DETAIL,
      inputSchema: {
        properties: {
          seed: { type: 'integer', title: 'Seed' },
        },
      },
    };
    wrap(<CompactReplicate operation="image" prompt="a cat" onGenerated={vi.fn()} />);
    await pickModel('text-to-image');
    expect(
      await screen.findByText('This model has no prompt field — the dialog prompt is ignored.')
    ).toBeTruthy();
  });
});
