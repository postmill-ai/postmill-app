import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useCollaboration } from './collaboration';
import type { DesignerDoc } from './designer.store';

// Minimal WebSocket mock that records instances and sent payloads.
class MockWS {
  static instances: MockWS[] = [];
  static OPEN = 1;
  // When true, `close()` delivers `onclose` on a timer, like a browser where
  // the close event lands after the next effect has already run.
  static asyncClose = false;
  static closeDelayMs = 50;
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
    if (MockWS.asyncClose) {
      setTimeout(() => this.onclose?.({ code }), MockWS.closeDelayMs);
      return;
    }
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
    MockWS.asyncClose = false;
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

  it('does not reconnect when Stop Sharing closes the socket asynchronously', () => {
    vi.useFakeTimers();
    MockWS.asyncClose = true;
    const cbs = {
      onRemoteDoc: vi.fn(),
      onConnectedChange: vi.fn(),
      onUnavailableChange: vi.fn(),
    };
    const { rerender } = renderHook(
      (props: { enabled?: boolean }) =>
        useCollaboration({
          designId: 'a',
          enabled: true,
          ...cbs,
          ...props,
        }),
      { initialProps: {} },
    );
    expect(MockWS.instances).toHaveLength(1);

    // Stop Sharing: the effect tears the connection down, but the browser's
    // close event arrives only after the disabled effect has already run.
    rerender({ enabled: false });
    act(() => vi.advanceTimersByTime(MockWS.closeDelayMs));
    act(() => vi.advanceTimersByTime(60_000));

    expect(MockWS.instances).toHaveLength(1);
  });

  it('never sends design B state to design A room when A closes asynchronously', () => {
    vi.useFakeTimers();
    MockWS.asyncClose = true;
    const cbs = {
      onRemoteDoc: vi.fn(),
      onConnectedChange: vi.fn(),
    };
    const { result, rerender } = renderHook(
      (props: { designId?: string }) =>
        useCollaboration({
          designId: 'a',
          enabled: true,
          ...cbs,
          ...props,
        }),
      { initialProps: {} },
    );
    const socketA = MockWS.instances[0];
    expect(socketA.url).toContain('room=design_a');

    // Switch A → B. The A socket's close event lands after B's socket exists.
    rerender({ designId: 'b' });
    expect(MockWS.instances).toHaveLength(2);
    const socketB = MockWS.instances[1];
    expect(socketB.url).toContain('room=design_b');
    act(() => socketB.onopen?.());
    const sentAfterOpenB = socketB.sent.length;

    act(() => vi.advanceTimersByTime(MockWS.closeDelayMs));
    // A queued open from the old connection must not push B's full state to A.
    act(() => socketA.onopen?.());
    expect(socketA.sent).toHaveLength(0);
    expect(MockWS.instances).toHaveLength(2);

    // B's edits still go to B's room, not a stale `wsRef`.
    act(() => result.current.sendUpdate({ ...imageDoc, version: 3 } as DesignerDoc));
    expect(socketB.sent.length).toBeGreaterThan(sentAfterOpenB);
    expect(socketA.sent).toHaveLength(0);

    // And the stale close must not schedule a ghost reconnect to A.
    act(() => vi.advanceTimersByTime(60_000));
    expect(MockWS.instances).toHaveLength(2);
    expect(socketA.sent).toHaveLength(0);
  });
});
