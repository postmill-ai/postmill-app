import { Readable } from 'stream';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  CaptionService,
  CAPTION_SOURCE_TOO_LARGE_MESSAGE,
  MAX_CAPTION_SOURCE_BYTES,
  MAX_WORDS_PER_SEGMENT,
} from './caption.service';
import { UnknownCompletionError } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';

const mockSafeFetch = vi.fn();

vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: any[]) => mockSafeFetch(...args),
}));

const mockSpawn = vi.fn();
const mockMkdtempSync = vi.fn();
const mockWriteFileSync = vi.fn();
const mockReadFileSync = vi.fn();
const mockRmSync = vi.fn();

vi.mock('fs', () => ({
  mkdtempSync: (...args: any[]) => mockMkdtempSync(...args),
  writeFileSync: (...args: any[]) => mockWriteFileSync(...args),
  readFileSync: (...args: any[]) => mockReadFileSync(...args),
  rmSync: (...args: any[]) => mockRmSync(...args),
}));

vi.mock('child_process', () => ({
  spawn: (...args: any[]) => mockSpawn(...args),
}));

const fakeCaptionedVideoBuffer = Buffer.from('fake-captioned-mp4-bytes');

function makeFfmpegProcess(exitCode = 0) {
  const handlers: Record<string, Array<(...args: any[]) => void>> = {};
  return {
    stderr: {
      on: vi.fn(),
    },
    on: vi.fn().mockImplementation((event: string, cb: (...args: any[]) => void) => {
      handlers[event] = handlers[event] || [];
      handlers[event].push(cb);
      if (event === 'close') {
        setTimeout(() => cb(exitCode), 0);
      }
    }),
    _trigger: (event: string, ...args: any[]) => {
      (handlers[event] || []).forEach((cb) => cb(...args));
    },
  };
}

function makeWords(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    word: `word${i + 1}`,
    start: i * 0.1,
    end: (i + 1) * 0.1,
  }));
}

function makeService(wordCount: number) {
  const words = makeWords(wordCount);
  const defaultsResolution = {
    resolve: vi.fn().mockResolvedValue({
      providerId: 'deepgram',
      version: 'v1',
      model: 'nova-2',
      source: 'stored',
    }),
  };
  const aiMediaService = {
    speechToTextWords: vi.fn().mockResolvedValue({
      text: words.map((w) => w.word).join(' '),
      words,
    }),
  };
  const lifecycle = {
    createPendingJob: vi.fn().mockResolvedValue({
      id: 'caption-job-1',
      organizationId: 'org-1',
      operation: 'caption',
      provider: 'deepgram',
    }),
    completeJobWithBuffer: vi.fn().mockResolvedValue(true),
    getJob: vi.fn().mockResolvedValue({
      id: 'caption-job-1',
      artifactUrl: '/uploads/captioned.mp4',
      status: 'completed',
    }),
    failJob: vi.fn().mockResolvedValue(undefined),
  };
  const readStoredFile = vi.fn().mockResolvedValue(Buffer.from('fake-source-mp4-bytes'));
  const storage = {
    resolveAdapterForFile: vi.fn().mockResolvedValue({
      adapter: { readFile: readStoredFile },
      configId: null,
    }),
  };
  const fileService = {
    getFileByPath: vi.fn().mockResolvedValue(null),
  };

  return {
    service: new CaptionService(
      defaultsResolution as never,
      aiMediaService as never,
      lifecycle as never,
      storage as never,
      fileService as never,
    ),
    mocks: { defaultsResolution, aiMediaService, lifecycle, storage, fileService, readStoredFile },
  };
}

function endlessVideoBody(chunkSize = 16 * 1024 * 1024) {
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

describe('CaptionService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSafeFetch.mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => Buffer.from('fake-source-mp4-bytes').buffer,
      headers: { get: () => 'video/mp4' },
    });
    mockMkdtempSync.mockReturnValue('/tmp/postmill-caption-xxx');
    mockReadFileSync.mockReturnValue(fakeCaptionedVideoBuffer);
    mockSpawn.mockImplementation(() => makeFfmpegProcess(0));
  });

  it('throws DefaultNotConfiguredError when no STT default is configured', async () => {
    const { service, mocks } = makeService(5);
    mocks.defaultsResolution.resolve.mockResolvedValue(null);

    await expect(
      service.captionVideo({ orgId: 'org-1', videoUrl: 'https://cdn.example.com/video.mp4' }),
    ).rejects.toThrow('No default configured for category: video-caption');
  });

  it('burns captions with segment grouping matching MAX_WORDS_PER_SEGMENT', async () => {
    const wordCount = MAX_WORDS_PER_SEGMENT + 1;
    const { service, mocks } = makeService(wordCount);

    const result = await service.captionVideo({
      orgId: 'org-1',
      videoUrl: 'https://cdn.example.com/video.mp4',
      style: 'srt',
    });

    expect(mocks.defaultsResolution.resolve).toHaveBeenCalledWith('media', 'video-caption', 'org-1');
    expect(mocks.lifecycle.createPendingJob).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        operation: 'caption',
        provider: 'deepgram',
        model: 'nova-2',
        version: 'v1',
      }),
    );

    expect(mocks.aiMediaService.speechToTextWords).toHaveBeenCalled();
    expect(mockSafeFetch).toHaveBeenCalledWith('https://cdn.example.com/video.mp4');

    expect(mocks.lifecycle.completeJobWithBuffer).toHaveBeenCalled();
    const completedBuffer = mocks.lifecycle.completeJobWithBuffer.mock.calls[0][1];
    expect(Buffer.isBuffer(completedBuffer)).toBe(true);
    expect(completedBuffer.toString()).toBe('fake-captioned-mp4-bytes');

    const completedMime = mocks.lifecycle.completeJobWithBuffer.mock.calls[0][2];
    expect(completedMime).toBe('video/mp4');

    const metadata = mocks.lifecycle.completeJobWithBuffer.mock.calls[0][3];
    expect(metadata.segments).toHaveLength(2);
    expect(metadata.segments[0].text.split(' ')).toHaveLength(MAX_WORDS_PER_SEGMENT);
    expect(metadata.segments[1].text.split(' ')).toHaveLength(1);

    expect(result).toBe('/uploads/captioned.mp4');
  });

  it('does not fail a caption job whose completion state is unknown', async () => {
    const { service, mocks } = makeService(5);
    mocks.lifecycle.completeJobWithBuffer.mockRejectedValueOnce(
      new UnknownCompletionError(new Error('database read unavailable')),
    );

    const result = await service.captionVideo({
      orgId: 'org-1',
      videoUrl: 'https://cdn.example.com/video.mp4',
    });

    expect(result).toBe('/uploads/captioned.mp4');
    expect(mocks.lifecycle.failJob).not.toHaveBeenCalled();
  });

  it('redacts the source video URL before persisting it in job inputJson', async () => {
    const { service, mocks } = makeService(1);
    const signedUrl =
      'https://signed-user:signed-pass@cdn.example.com:8443/private/video.mp4?X-Amz-Signature=secret-signature&X-Amz-Credential=secret-credential#secret-fragment';

    await service.captionVideo({ orgId: 'org-1', videoUrl: signedUrl });

    const inputJson = mocks.lifecycle.createPendingJob.mock.calls[0][0].inputJson as string;
    expect(JSON.parse(inputJson)).toEqual({ videoUrl: 'https://cdn.example.com:8443' });
    expect(inputJson).not.toContain('signed-user');
    expect(inputJson).not.toContain('signed-pass');
    expect(inputJson).not.toContain('/private/video.mp4');
    expect(inputJson).not.toContain('secret-signature');
    expect(inputJson).not.toContain('secret-credential');
    expect(inputJson).not.toContain('secret-fragment');
  });

  it('still redacts job inputJson when the source video download fails', async () => {
    const { service, mocks } = makeService(1);
    mockSafeFetch.mockResolvedValue({
      ok: false,
      status: 403,
      headers: { get: () => null },
    });
    const signedUrl = 'https://cdn.example.com/video.mp4?token=secret-token#frag';

    await expect(
      service.captionVideo({ orgId: 'org-1', videoUrl: signedUrl }),
    ).rejects.toThrow();

    const inputJson = mocks.lifecycle.createPendingJob.mock.calls[0][0].inputJson as string;
    expect(JSON.parse(inputJson)).toEqual({ videoUrl: 'https://cdn.example.com' });
    expect(inputJson).not.toContain('token');
    expect(inputJson).not.toContain('secret-token');
    expect(inputJson).not.toContain('frag');
  });

  it('strips {, } override tokens and newlines from caption text before burn-in (6.4)', async () => {
    const { service, mocks } = makeService(1);
    mocks.aiMediaService.speechToTextWords.mockResolvedValue({
      text: 'x',
      // A crafted transcript word carrying an ASS override token + a newline.
      words: [{ word: 'hi{\\an8}\nthere.', start: 0, end: 1 }],
    });

    await service.captionVideo({
      orgId: 'org-1',
      videoUrl: 'https://cdn.example.com/video.mp4',
      style: 'ass',
    });

    const assWrite = mockWriteFileSync.mock.calls.find(([p]: any[]) =>
      String(p).endsWith('.ass'),
    );
    expect(assWrite).toBeDefined();
    const content = assWrite![1] as string;
    const dialogue = content
      .split('\n')
      .find((l) => l.startsWith('Dialogue:'));
    expect(dialogue).toBeDefined();
    // The override delimiters and injected newline are gone.
    expect(dialogue).not.toContain('{');
    expect(dialogue).not.toContain('}');
    expect(dialogue).toContain('an8');
    // The whole Events section is a single Dialogue line (no newline-split cue).
    const dialogueLines = content
      .split('\n')
      .filter((l) => l.startsWith('Dialogue:'));
    expect(dialogueLines).toHaveLength(1);
  });

  it('redacts signed source URLs from download failures and stored job errors', async () => {
    const { service, mocks } = makeService(1);
    mockSafeFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      headers: { get: () => null },
    });

    const error = await service
      .captionVideo({
        orgId: 'org-1',
        videoUrl:
          'https://user:pass@cdn.example.com/video.mp4?X-Amz-Signature=secret&X-Amz-Credential=key#frag',
      })
      .catch((err: Error) => err);

    expect(error.message).toBe('Video download failed (403) from https://cdn.example.com');
    expect(mocks.lifecycle.failJob).toHaveBeenCalledWith(expect.anything(), error.message);
    expect(String(mocks.lifecycle.failJob.mock.calls[0][1])).not.toContain('secret');
    expect(String(mocks.lifecycle.failJob.mock.calls[0][1])).not.toContain('user:pass');
  });

  it('rejects an oversized stored File from its metadata before reading any bytes', async () => {
    const { service, mocks } = makeService(1);
    mocks.fileService.getFileByPath.mockResolvedValue({
      id: 'file-1',
      path: 'uploads/video.mp4',
      fileSize: MAX_CAPTION_SOURCE_BYTES + 1,
      folderId: null,
    });

    await expect(
      service.captionVideo({ orgId: 'org-1', videoUrl: 'uploads/video.mp4' }),
    ).rejects.toThrow(CAPTION_SOURCE_TOO_LARGE_MESSAGE);

    expect(mocks.storage.resolveAdapterForFile).not.toHaveBeenCalled();
    expect(mocks.readStoredFile).not.toHaveBeenCalled();
    expect(mockSafeFetch).not.toHaveBeenCalled();
    expect(mocks.aiMediaService.speechToTextWords).not.toHaveBeenCalled();
    expect(mocks.lifecycle.failJob).toHaveBeenCalledWith(
      expect.anything(),
      CAPTION_SOURCE_TOO_LARGE_MESSAGE,
    );
  });

  it('backstops an oversized stored File when its fileSize metadata is stale or zero', async () => {
    const { service, mocks } = makeService(1);
    mocks.fileService.getFileByPath.mockResolvedValue({
      id: 'file-1',
      path: 'uploads/video.mp4',
      fileSize: 0,
      folderId: null,
    });
    // Fake the length only: the service rejects on buffer.length before using the bytes.
    mocks.readStoredFile.mockResolvedValue({
      length: MAX_CAPTION_SOURCE_BYTES + 1,
    } as unknown as Buffer);

    await expect(
      service.captionVideo({ orgId: 'org-1', videoUrl: 'uploads/video.mp4' }),
    ).rejects.toThrow(CAPTION_SOURCE_TOO_LARGE_MESSAGE);

    expect(mocks.readStoredFile).toHaveBeenCalledTimes(1);
    expect(mocks.aiMediaService.speechToTextWords).not.toHaveBeenCalled();
  });

  it('rejects an oversized declared remote Content-Length before reading the body', async () => {
    const { service, mocks } = makeService(1);
    const body = endlessVideoBody();
    const arrayBuffer = vi.fn(async () => {
      throw new Error('the body must not be read');
    });
    mockSafeFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: body.stream,
      arrayBuffer,
      headers: new Headers({
        'content-length': String(MAX_CAPTION_SOURCE_BYTES + 1),
        'content-type': 'video/mp4',
      }),
    });

    await expect(
      service.captionVideo({ orgId: 'org-1', videoUrl: 'https://cdn.example.com/video.mp4' }),
    ).rejects.toThrow(CAPTION_SOURCE_TOO_LARGE_MESSAGE);

    expect(body.pulls()).toBe(0);
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(mocks.aiMediaService.speechToTextWords).not.toHaveBeenCalled();
  });

  it.each([
    ['chunked without Content-Length', {}],
    ['lying small Content-Length', { 'content-length': '1024' }],
  ])(
    'aborts an endless remote stream at the ceiling (%s)',
    async (_label, extraHeaders) => {
      const { service, mocks } = makeService(1);
      const chunkSize = 16 * 1024 * 1024;
      const body = endlessVideoBody(chunkSize);
      mockSafeFetch.mockResolvedValue({
        ok: true,
        status: 200,
        body: body.stream,
        arrayBuffer: vi.fn(async () => {
          throw new Error('the capped reader must not call arrayBuffer()');
        }),
        headers: new Headers({ ...extraHeaders, 'content-type': 'video/mp4' }),
      });

      await expect(
        service.captionVideo({ orgId: 'org-1', videoUrl: 'https://cdn.example.com/video.mp4' }),
      ).rejects.toThrow(CAPTION_SOURCE_TOO_LARGE_MESSAGE);

      // Stops on the chunk that crosses the ceiling instead of draining the stream.
      expect(body.pulls()).toBe(Math.floor(MAX_CAPTION_SOURCE_BYTES / chunkSize) + 1);
      expect(mocks.aiMediaService.speechToTextWords).not.toHaveBeenCalled();
      expect(mocks.lifecycle.failJob).toHaveBeenCalledWith(
        expect.anything(),
        CAPTION_SOURCE_TOO_LARGE_MESSAGE,
      );
    },
  );

  it('reads a normal stored File and a normal remote body through the same ceiling', async () => {
    const stored = makeService(1);
    stored.mocks.fileService.getFileByPath.mockResolvedValue({
      id: 'file-1',
      path: 'uploads/video.mp4',
      fileSize: 1024,
      folderId: null,
    });

    await expect(
      stored.service.captionVideo({ orgId: 'org-1', videoUrl: 'uploads/video.mp4' }),
    ).resolves.toBe('/uploads/captioned.mp4');
    expect(stored.mocks.readStoredFile).toHaveBeenCalledTimes(1);

    const remote = makeService(1);
    mockSafeFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: Readable.from([Buffer.from('fake-source-mp4-bytes')]),
      arrayBuffer: vi.fn(async () => {
        throw new Error('the capped reader must not call arrayBuffer()');
      }),
      headers: new Headers({ 'content-type': 'video/webm' }),
    });

    await expect(
      remote.service.captionVideo({ orgId: 'org-1', videoUrl: 'https://cdn.example.com/video.webm' }),
    ).resolves.toBe('/uploads/captioned.mp4');
    expect(remote.mocks.aiMediaService.speechToTextWords).toHaveBeenCalled();
  });
});
