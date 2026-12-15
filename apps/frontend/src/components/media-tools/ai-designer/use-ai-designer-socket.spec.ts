import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';

const hoisted = vi.hoisted(() => ({
  io: vi.fn(),
  backendUrl: 'http://localhost:4007/api',
}));

vi.mock('socket.io-client', () => ({ io: hoisted.io }));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ backendUrl: hoisted.backendUrl }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}));

import { useAiDesignerSocket } from './use-ai-designer-socket';

function fakeSocket() {
  return {
    connected: false,
    on: vi.fn(),
    emit: vi.fn(),
    disconnect: vi.fn(),
    connect: vi.fn(),
  };
}

describe('useAiDesignerSocket transport target', () => {
  beforeEach(() => {
    hoisted.backendUrl = 'http://localhost:4007/api';
    hoisted.io.mockReset();
    hoisted.io.mockReturnValue(fakeSocket());
  });

  it('moves the backend path prefix off the namespace and onto the engine path', () => {
    renderHook(() => useAiDesignerSocket({}));

    expect(hoisted.io).toHaveBeenCalledTimes(1);
    const [url, options] = hoisted.io.mock.calls[0];

    // socket.io would otherwise treat `/api/ai-designer` as the namespace and
    // dial `/socket.io/` (Next.js in the bundled image) instead of the gateway.
    expect(url).toBe('http://localhost:4007/ai-designer');
    expect(options).toMatchObject({ path: '/api/socket.io' });
  });

  it('keeps the default engine path when the backend URL has no prefix', () => {
    hoisted.backendUrl = 'http://localhost:3000';

    renderHook(() => useAiDesignerSocket({}));

    const [url, options] = hoisted.io.mock.calls[0];
    expect(url).toBe('http://localhost:3000/ai-designer');
    expect(options).toMatchObject({ path: '/socket.io' });
  });

  it('does not open a socket when disabled', () => {
    renderHook(() => useAiDesignerSocket({}, { enabled: false }));

    expect(hoisted.io).not.toHaveBeenCalled();
  });
});
