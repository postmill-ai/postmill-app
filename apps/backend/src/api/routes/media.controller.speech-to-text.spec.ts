import 'reflect-metadata';
import { Readable } from 'stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The controller module imports the shared ioRedis client at load time; stub it
// so importing the controller never opens a real Redis connection.
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: vi.fn(), set: vi.fn(), keys: vi.fn(), del: vi.fn() },
}));

const { safeFetchMock } = vi.hoisted(() => ({ safeFetchMock: vi.fn() }));
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: unknown[]) => safeFetchMock(...args),
}));

import { HttpStatus } from '@nestjs/common';
import {
  MediaController,
  SPEECH_AUDIO_MAX_BYTES,
  SPEECH_AUDIO_TOO_LARGE_MESSAGE,
} from './media.controller';

const org = { id: 'org-1' } as any;
const user = { id: 'user-1' } as any;
const audioUrl = 'https://cdn.example.test/audio.mp3';

function build() {
  const aiMediaService = {
    speechToText: vi.fn().mockResolvedValue('transcribed text'),
    speechToTextWords: vi.fn().mockResolvedValue({
      text: 'transcribed text',
      words: [{ word: 'transcribed', start: 0, end: 0.5 }],
    }),
  };
  const controller = new MediaController(
    {} as any, // _aiDefaults
    aiMediaService as any,
    {} as any, // _defaultsResolution
    {} as any, // _fileService
    {} as any, // _storageService
    {} as any, // _stockMediaService
    {} as any, // _brandsService
    {} as any, // _videoSegmentTransform
    {} as any, // _designerAssistant
    { notify: vi.fn().mockResolvedValue(undefined) } as any, // _notificationService
  );
  return { controller, aiMediaService };
}

function responseFrom(
  body: unknown,
  headers: Record<string, string> = {},
) {
  const arrayBuffer = vi.fn(async () => {
    throw new Error('the capped reader must not call arrayBuffer()');
  });
  return {
    ok: true,
    headers: new Headers(headers),
    body,
    arrayBuffer,
  } as unknown as Response;
}

function endlessAudio(chunkSize = 1024 * 1024) {
  let pulls = 0;
  const stream = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        pulls++;
        yield Buffer.alloc(chunkSize, 1);
      }
    },
  };
  return { stream, pulls: () => pulls };
}

beforeEach(() => {
  safeFetchMock.mockReset();
});

describe('MediaController — speech-to-text audio download cap', () => {
  it('transcribes a normal audio file read through the capped stream', async () => {
    safeFetchMock.mockResolvedValue(
      responseFrom(Readable.from([Buffer.from('audio-bytes')])),
    );
    const { controller, aiMediaService } = build();

    await expect(controller.speechToText(org, user, audioUrl)).resolves.toEqual({
      text: 'transcribed text',
    });
    expect(aiMediaService.speechToText).toHaveBeenCalledWith(
      Buffer.from('audio-bytes'),
      { orgId: 'org-1', userId: 'user-1', persistTranscript: true },
    );
  });

  it('returns word timings for a normal audio file read through the capped stream', async () => {
    safeFetchMock.mockResolvedValue(
      responseFrom(Readable.from([Buffer.from('audio-bytes')])),
    );
    const { controller, aiMediaService } = build();

    const result = await controller.speechToTextWords(org, user, audioUrl);

    expect(result).toEqual({
      text: 'transcribed text',
      words: [{ word: 'transcribed', start: 0, end: 0.5 }],
    });
    expect(aiMediaService.speechToTextWords).toHaveBeenCalledWith(
      Buffer.from('audio-bytes'),
      { orgId: 'org-1', userId: 'user-1' },
    );
  });

  it.each([
    ['speech-to-text', (controller: MediaController) => controller.speechToText(org, user, audioUrl)],
    [
      'speech-to-text-words',
      (controller: MediaController) => controller.speechToTextWords(org, user, audioUrl),
    ],
  ])('%s aborts an endless chunked body at the cap with 413', async (_name, call) => {
    const chunkSize = 16 * 1024 * 1024;
    const body = endlessAudio(chunkSize);
    safeFetchMock.mockResolvedValue(responseFrom(body.stream));
    const { controller, aiMediaService } = build();

    await expect(call(controller)).rejects.toMatchObject({
      status: HttpStatus.PAYLOAD_TOO_LARGE,
      message: SPEECH_AUDIO_TOO_LARGE_MESSAGE,
    });

    // The reader stops after the chunk that crosses the cap: it never drains
    // the endless body into a single buffer.
    expect(body.pulls()).toBe(Math.floor(SPEECH_AUDIO_MAX_BYTES / chunkSize) + 1);
    expect(aiMediaService.speechToText).not.toHaveBeenCalled();
    expect(aiMediaService.speechToTextWords).not.toHaveBeenCalled();
  });

  it('aborts a real fetch body at the cap with 413 and cancels it without unhandled rejections', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(16 * 1024 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    safeFetchMock.mockResolvedValue(new Response(body));
    const { controller } = build();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(controller.speechToText(org, user, audioUrl)).rejects.toMatchObject({
        status: HttpStatus.PAYLOAD_TOO_LARGE,
        message: SPEECH_AUDIO_TOO_LARGE_MESSAGE,
      });
      // Give any escaped rejection a turn to surface before asserting none did.
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    expect(unhandled).toEqual([]);
    expect(cancelled).toBe(true);
  });

  it('rejects a declared oversized upload from content-length with 413 before reading it', async () => {
    const body = endlessAudio();
    safeFetchMock.mockResolvedValue(
      responseFrom(body.stream, {
        'content-length': String(SPEECH_AUDIO_MAX_BYTES + 1),
      }),
    );
    const { controller } = build();

    await expect(controller.speechToText(org, user, audioUrl)).rejects.toMatchObject({
      status: HttpStatus.PAYLOAD_TOO_LARGE,
      message: SPEECH_AUDIO_TOO_LARGE_MESSAGE,
    });
    expect(body.pulls()).toBe(0);
  });

  it('keeps an upstream fetch failure as 400', async () => {
    safeFetchMock.mockResolvedValue({ ok: false, status: 404 } as Response);
    const { controller, aiMediaService } = build();

    await expect(controller.speechToText(org, user, audioUrl)).rejects.toMatchObject({
      status: HttpStatus.BAD_REQUEST,
    });
    expect(aiMediaService.speechToText).not.toHaveBeenCalled();
  });
});
