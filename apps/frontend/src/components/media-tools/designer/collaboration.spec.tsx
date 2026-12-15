import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useCollaboration } from './collaboration';
import type { DesignerDoc } from './designer.store';

// Minimal WebSocket mock that records instances and sent payloads.
class MockWS {
  static instances: MockWS[] = [];
  static OPEN = 1;
  readyState = 1;
  binaryType = '';
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: any) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor(public url: string) {
    MockWS.instances.push(this);
  }
  send(data: any) {
    this.sent.push(data);
  }
  close(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const imageDoc: DesignerDoc = {
  version: 2,
  mode: 'image',
  outputs: [] as any,
} as any;

describe('useCollaboration (4.4)', () => {
  beforeEach(() => {
    MockWS.instances = [];
    (globalThis as any).WebSocket = MockWS as any;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('keeps the backend URL path when building the socket URL', () => {
    vi.stubEnv('NEXT_PUBLIC_BACKEND_URL', 'http://localhost:4007/api');

    renderHook(() =>
      useCollaboration({
        designId: 'd1',
        enabled: true,
        onRemoteDoc: vi.fn(),
        onConnectedChange: vi.fn(),
        onPeerTimeline: vi.fn(),
        onPeerImage: vi.fn(),
      }),
    );

    expect(MockWS.instances[0].url).toBe(
      'ws://localhost:4007/api/collaboration?room=design_d1',
    );
  });

  it('does not tear down / rebuild the socket when the parent re-renders with the same callbacks', () => {
    const cbs = {
      onRemoteDoc: vi.fn(),
      onConnectedChange: vi.fn(),
      onPeerTimeline: vi.fn(),
      onPeerImage: vi.fn(),
    };
    const { rerender } = renderHook(
      (props: any) =>
        useCollaboration({
          designId: 'd1',
          enabled: true,
          ...cbs,
          ...props,
        }),
      { initialProps: {} },
    );
    expect(MockWS.instances.length).toBe(1);
    // Re-render several times with the SAME (stable) callback identities.
    rerender({});
    rerender({});
    rerender({});
    // No new socket constructed → the effect did not re-run.
    expect(MockWS.instances.length).toBe(1);
  });

  it('broadcasts an incremental delta on a local edit (not before the socket opens)', () => {
    const { result } = renderHook(() =>
      useCollaboration({
        designId: 'd1',
        enabled: true,
        onRemoteDoc: vi.fn(),
        onConnectedChange: vi.fn(),
        onPeerTimeline: vi.fn(),
        onPeerImage: vi.fn(),
      }),
    );
    const ws = MockWS.instances[0];
    // Open the socket (fires the one full-state catch-up send).
    act(() => ws.onopen?.());
    const afterOpen = ws.sent.length;

    // A local edit → the update observer forwards a delta.
    act(() => result.current.sendUpdate({ ...imageDoc } as DesignerDoc));
    expect(ws.sent.length).toBeGreaterThan(afterOpen);
    const delta = ws.sent[ws.sent.length - 1];
    expect(delta).toBeInstanceOf(Uint8Array);
  });

  it.each([1009, 4001, 4002, 4003, 4004, 4005])(
    'does not reconnect after permanent refusal close code %i',
    (code) => {
      vi.useFakeTimers();
      const onUnavailableChange = vi.fn();
      renderHook(() =>
        useCollaboration({
          designId: 'd1',
          enabled: true,
          onRemoteDoc: vi.fn(),
          onUnavailableChange,
        }),
      );

      act(() => MockWS.instances[0].onclose?.({ code }));
      act(() => vi.advanceTimersByTime(60_000));

      expect(MockWS.instances).toHaveLength(1);
      expect(onUnavailableChange).toHaveBeenLastCalledWith(
        code === 1009 ? 'too_large' : 'refused',
      );
    },
  );

  it('reconnects transient closes with exponential backoff capped at 30 seconds', () => {
    vi.useFakeTimers();
    renderHook(() =>
      useCollaboration({
        designId: 'd1',
        enabled: true,
        onRemoteDoc: vi.fn(),
      }),
    );

    for (const delay of [2000, 4000, 8000, 16_000, 30_000, 30_000]) {
      const socketCount = MockWS.instances.length;
      act(() => MockWS.instances[socketCount - 1].onclose?.({ code: 1006 }));
      act(() => vi.advanceTimersByTime(delay - 1));
      expect(MockWS.instances).toHaveLength(socketCount);
      act(() => vi.advanceTimersByTime(1));
      expect(MockWS.instances).toHaveLength(socketCount + 1);
    }
  });

  it('keeps backing off when refusals arrive after the socket upgrades', () => {
    vi.useFakeTimers();
    renderHook(() =>
      useCollaboration({
        designId: 'd1',
        enabled: true,
        onRemoteDoc: vi.fn(),
      }),
    );

    // The socket opens before the server authenticates it, so an early close
    // after onopen must not reset the backoff.
    for (const delay of [2000, 4000, 8000]) {
      const socketCount = MockWS.instances.length;
      act(() => MockWS.instances[socketCount - 1].onopen?.());
      act(() => MockWS.instances[socketCount - 1].onclose?.({ code: 1011 }));
      act(() => vi.advanceTimersByTime(delay - 1));
      expect(MockWS.instances).toHaveLength(socketCount);
      act(() => vi.advanceTimersByTime(1));
      expect(MockWS.instances).toHaveLength(socketCount + 1);
    }

    // The first frame means the join succeeded; a later transient close starts
    // the backoff over at 2 s.
    const socketCount = MockWS.instances.length;
    act(() => MockWS.instances[socketCount - 1].onopen?.());
    act(() => MockWS.instances[socketCount - 1].onmessage?.(
      { data: new Uint8Array([0, 0]).buffer },
    ));
    act(() => MockWS.instances[socketCount - 1].onclose?.({ code: 1006 }));
    act(() => vi.advanceTimersByTime(1999));
    expect(MockWS.instances).toHaveLength(socketCount);
    act(() => vi.advanceTimersByTime(1));
    expect(MockWS.instances).toHaveLength(socketCount + 1);
  });
});
