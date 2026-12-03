import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const safeFetch = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch,
  outboundTimeoutMs: () => 30_000,
}));

import { MediaStreamService } from './media-stream.service';

const request = () => {
  const req = new EventEmitter() as any;
  req.aborted = false;
  return req;
};

const response = () => {
  const res = new PassThrough() as any;
  res.status = vi.fn(() => res);
  res.type = vi.fn(() => res);
  res.send = vi.fn(() => res);
  res.setHeader = vi.fn();
  return res;
};

describe('MediaStreamService', () => {
  beforeEach(() => {
    safeFetch.mockReset();
  });

  it('returns a controlled 502 for an upstream timeout', async () => {
    safeFetch.mockRejectedValue(new Error('safeFetch request timed out after 30000ms'));
    const req = request();
    const res = response();

    await new MediaStreamService().streamExternalUrl('https://cdn.example.com/video.mp4', req, res);

    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.send).toHaveBeenCalledWith('Upstream error');
  });

  it('does not send an error response after an aborted client disconnects', async () => {
    const req = request();
    const res = response();
    safeFetch.mockImplementation((_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason));
    }));

    const pending = new MediaStreamService().streamExternalUrl('https://cdn.example.com/video.mp4', req, res);
    req.aborted = true;
    req.emit('aborted');
    await pending;

    expect(res.status).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
  });

  it('removes abort listeners after the upstream request settles', async () => {
    safeFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Unavailable' });
    const req = request();
    const res = response();

    await new MediaStreamService().streamExternalUrl('https://cdn.example.com/video.mp4', req, res);

    expect(req.listenerCount('aborted')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
  });

  it('releases the upstream request when it answers with an error status', async () => {
    let signal: AbortSignal | undefined;
    safeFetch.mockImplementation(async (_url, options) => {
      signal = options.signal;
      return { ok: false, status: 503, statusText: 'Unavailable' };
    });
    const req = request();
    const res = response();

    await new MediaStreamService().streamExternalUrl('https://cdn.example.com/video.mp4', req, res);

    expect(signal!.aborted).toBe(true);
  });

  it('contains an upstream body stream failure', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new Error('Premature close'));
      },
    });
    safeFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body,
    });
    const req = request();
    const res = response();

    await expect(
      new MediaStreamService().streamExternalUrl('https://cdn.example.com/video.mp4', req, res)
    ).resolves.toBeUndefined();
  });

  it('delivers an active transfer whose total duration exceeds the default timeout', async () => {
    vi.useFakeTimers();
    const req = request();
    const res = response();
    const chunks: string[] = [];
    res.on('data', (chunk) => chunks.push(chunk.toString()));
    safeFetch.mockImplementation(async (_url, options) => {
      const defaultTimeout = new AbortController();
      const defaultTimer = setTimeout(() => defaultTimeout.abort(), 30_000);
      const signal = options.timeoutMs === 0
        ? options.signal
        : AbortSignal.any([options.signal, defaultTimeout.signal]);
      const scheduled: ReturnType<typeof setTimeout>[] = [];
      let streamController: ReadableStreamDefaultController;
      const body = new ReadableStream({
        start(controller) {
          streamController = controller;
          controller.enqueue('first');
          scheduled.push(setTimeout(() => controller.enqueue('second'), 20_000));
          scheduled.push(setTimeout(() => {
            controller.enqueue('third');
            controller.close();
          }, 40_000));
        },
      });
      signal.addEventListener('abort', () => {
        clearTimeout(defaultTimer);
        scheduled.forEach(clearTimeout);
        streamController.error(new Error('Timeout'));
      });
      return { ok: true, status: 200, headers: new Headers(), body };
    });

    try {
      const pending = new MediaStreamService().streamExternalUrl('https://cdn.example.com/video.mp4', req, res);
      await vi.advanceTimersByTimeAsync(40_000);
      await pending;

      expect(chunks.join('')).toBe('firstsecondthird');
      expect(safeFetch.mock.calls[0][1].timeoutMs).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts when the upstream never answers within the stall timeout', async () => {
    vi.useFakeTimers();
    const req = request();
    const res = response();
    safeFetch.mockImplementation((_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason));
    }));
    const pending = new MediaStreamService().streamExternalUrl('https://cdn.example.com/video.mp4', req, res);

    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(res.status).toHaveBeenCalledWith(502);
    } finally {
      req.aborted = true;
      req.emit('aborted');
      await pending;
      vi.useRealTimers();
    }
  });
});
