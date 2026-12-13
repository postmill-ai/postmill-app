import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const fetchMock = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback || key,
}));

import { useGenerate } from './use-generate';
import { useReplicateStore } from './replicate.store';

const MODEL = {
  id: 'black-forest-labs/flux-dev',
  name: 'Flux Dev',
  coverImageUrl: null,
  warm: true,
  versionId: 'v1',
  inputSchema: {
    required: ['prompt'],
    properties: { prompt: { type: 'string', title: 'Prompt' } },
  },
};

beforeEach(() => {
  useReplicateStore.getState().reset();
  useReplicateStore.setState({
    selectedModel: MODEL,
    selectedCategory: 'text-to-image',
    formInput: { prompt: 'a cat' },
    saveFolderId: null,
    runState: 'idle',
    error: null,
    budgetExceeded: false,
  });
  fetchMock.mockReset();
});

afterEach(() => {
  useReplicateStore.getState().reset();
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
});
