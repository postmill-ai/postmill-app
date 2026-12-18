import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSafeFetch = vi.fn();
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: any[]) => mockSafeFetch(...args),
}));

const mockExecFile = vi.fn();
let mockExecFileChild: { kill: (signal?: NodeJS.Signals) => boolean } | undefined;
vi.mock('child_process', () => {
  const execFile: any = (...args: any[]) => mockExecFile(...args);
  // Mirror Node's execFile promisification: the returned promise carries the
  // spawned `child`, which the deadline helper needs in order to SIGKILL it.
  execFile[Symbol.for('nodejs.util.promisify.custom')] = (
    file: string,
    args: string[],
    options?: { signal?: AbortSignal },
  ) => {
    let resolvePromise: (value: unknown) => void = () => {};
    let rejectPromise: (reason?: unknown) => void = () => {};
    const pending: any = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    if (mockExecFileChild) pending.child = mockExecFileChild;
    const onAbort = () => rejectPromise(options?.signal?.reason ?? new Error('aborted'));
    if (options?.signal?.aborted) {
      onAbort();
    } else {
      options?.signal?.addEventListener('abort', onAbort, { once: true });
    }
    mockExecFile(file, args, options, (err: Error | null, stdout: unknown) => {
      options?.signal?.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(stdout);
    });
    return pending;
  };
  return { execFile };
});

const mockWriteFile = vi.fn();
const mockReadFile = vi.fn();
const mockUnlink = vi.fn();
const mockMkdtemp = vi.fn();
const mockRm = vi.fn();

vi.mock('fs/promises', () => ({
  writeFile: (...args: any[]) => mockWriteFile(...args),
  readFile: (...args: any[]) => mockReadFile(...args),
  unlink: (...args: any[]) => mockUnlink(...args),
  mkdtemp: (...args: any[]) => mockMkdtemp(...args),
  rm: (...args: any[]) => mockRm(...args),
}));

import { mergeClips, mergeLocalFiles } from './video-merge';

const MAX_CLIP_SIZE = 500 * 1024 * 1024;
const CHUNK_SIZE = 16 * 1024 * 1024;

const WORK_DIR = '/tmp/replicate-merge-test';

function clipPath(index: number) {
  return `${WORK_DIR}/clip_${index}.mp4`;
}

interface MockBodyStream {
  body: AsyncIterable<Buffer>;
  bytesRead: () => number;
}

function streamOf(chunks: Buffer[]): MockBodyStream {
  let bytes = 0;
  return {
    body: {
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) {
          bytes += chunk.length;
          yield chunk;
        }
      },
    },
    bytesRead: () => bytes,
  };
}

// Lazily emits `totalBytes` without ever holding the whole body in memory, so
// the cap tests exercise real mid-stream cancellation rather than an already
// allocated Buffer.
function lazyStream(totalBytes: number, chunkSize = CHUNK_SIZE): MockBodyStream {
  let bytes = 0;
  return {
    body: {
      async *[Symbol.asyncIterator]() {
        while (bytes < totalBytes) {
          const n = Math.min(chunkSize, totalBytes - bytes);
          bytes += n;
          yield Buffer.alloc(n, 1);
        }
      },
    },
    bytesRead: () => bytes,
  };
}

function lazyDestroyableStream(totalBytes: number, chunkSize = CHUNK_SIZE) {
  const inner = lazyStream(totalBytes, chunkSize);
  const destroy = vi.fn();
  return {
    body: {
      [Symbol.asyncIterator]: () => inner.body[Symbol.asyncIterator](),
      destroy,
    },
    bytesRead: inner.bytesRead,
    destroy,
  };
}

function setExecFileMock(
  durationMap: Record<string, number> = {},
  ffmpegSuccess = true,
  silentFiles: string[] = [],
) {
  mockExecFile.mockImplementation((...args: any[]) => {
    const callback = args[args.length - 1] as (
      err: Error | null,
      stdout: string,
      stderr: string,
    ) => void;
    const cmd = args[0] as string;
    const cmdArgs = (args[1] ?? []) as string[];

    if (cmd === 'ffprobe') {
      const filePath = cmdArgs.find((a) => a.endsWith('.mp4')) || '';
      const selectIdx = cmdArgs.indexOf('-select_streams');
      const isAudioProbe = selectIdx !== -1 && cmdArgs[selectIdx + 1] === 'a';
      if (isAudioProbe) {
        callback(null, silentFiles.includes(filePath) ? '' : '1', '');
        return undefined as any;
      }
      const duration = durationMap[filePath] ?? 10;
      callback(null, String(duration), '');
      return undefined as any;
    }

    if (cmd === 'ffmpeg') {
      if (!ffmpegSuccess) {
        callback(new Error('ffmpeg failed'), '', '');
        return undefined as any;
      }
      callback(null, '', '');
      return undefined as any;
    }

    callback(new Error(`Unexpected command: ${cmd}`), '', '');
    return undefined as any;
  });
}

function mockStorageWithBuffer(buffer: Buffer) {
  return {
    resolveAdapterForFolder: vi.fn(),
    resolveAdapterForFile: vi.fn().mockResolvedValue({
      adapter: { readFile: vi.fn().mockResolvedValue(buffer) },
      configId: null,
    }),
  } as any;
}

function buildUrlResponse(
  body: Buffer | MockBodyStream,
  headers: Record<string, string> = {},
) {
  const stream = Buffer.isBuffer(body) ? streamOf([body]) : body;
  const arrayBuffer = vi.fn(async () => {
    throw new Error('arrayBuffer must not be used for capped downloads');
  });
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
    body: stream.body,
    arrayBuffer,
    bytesRead: stream.bytesRead,
  };
}

function mockUrlResponse(
  body: Buffer | MockBodyStream,
  headers: Record<string, string> = {},
) {
  const response = buildUrlResponse(body, headers);
  mockSafeFetch.mockResolvedValue(response);
  return response;
}

function getFfmpegArgs(): string[] {
  const call = mockExecFile.mock.calls.find((c) => c[0] === 'ffmpeg');
  expect(call).toBeDefined();
  return (call![1] as string[]) ?? [];
}

describe('mergeClips', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFile.mockReset();
    mockSafeFetch.mockReset();
    mockWriteFile.mockResolvedValue(undefined);
    mockReadFile.mockResolvedValue(Buffer.from('merged'));
    mockUnlink.mockResolvedValue(undefined);
    mockRm.mockResolvedValue(undefined);
    mockMkdtemp.mockResolvedValue(WORK_DIR);
    mockExecFileChild = undefined;
  });

  it('uses -c copy for a single clip', async () => {
    setExecFileMock();
    mockUrlResponse(Buffer.alloc(1024));

    await mergeClips(
      [{ url: 'https://example.com/clip.mp4' }],
      [],
      'org1',
      mockStorageWithBuffer(Buffer.alloc(1024)),
      async (fileId) => ({ path: `/storage/${fileId}`, storageProviderId: null }),
    );

    const args = getFfmpegArgs();
    expect(args).toContain('-c');
    expect(args[args.indexOf('-c') + 1]).toBe('copy');
    expect(args).not.toContain('-filter_complex');
  });

  it('builds a valid filter_complex for multi-clip merges', async () => {
    setExecFileMock({
      [clipPath(0)]: 5,
      [clipPath(1)]: 4,
      [clipPath(2)]: 6,
    });
    mockUrlResponse(Buffer.alloc(1024));

    await mergeClips(
      [
        { url: 'https://example.com/a.mp4' },
        { url: 'https://example.com/b.mp4' },
        { url: 'https://example.com/c.mp4' },
      ],
      [{ type: 'fade' }, { type: 'fade' }],
      'org1',
      mockStorageWithBuffer(Buffer.alloc(1024)),
      async (fileId) => ({ path: `/storage/${fileId}`, storageProviderId: null }),
    );

    const args = getFfmpegArgs();
    const filterIdx = args.indexOf('-filter_complex');
    expect(filterIdx).toBeGreaterThan(-1);
    const filterComplex = args[filterIdx + 1];

    // Video chain uses xfade only on video labels.
    expect(filterComplex).toContain('[0:v][1:v]xfade=transition=fade:duration=0.5:offset=4.5[v1];');
    expect(filterComplex).toContain('[v1][2:v]xfade=transition=fade:duration=0.5:offset=8[v2];');

    // Audio chain uses acrossfade with bracketed labels.
    expect(filterComplex).toContain('[0:a][1:a]acrossfade=d=0.5[a1];');
    expect(filterComplex).toContain('[a1][2:a]acrossfade=d=0.5[a2]');

    // ffmpeg 5.1 parses a trailing ';' as an empty filter ("No such filter: ''").
    expect(filterComplex.endsWith(';')).toBe(false);

    // Audio labels never leak into the xfade expression.
    expect(filterComplex).not.toMatch(/xfade=[^[]*\[\d:a\]/);

    // Maps to final chained outputs. Filtergraph labels stay bracketed so
    // ffmpeg selects the filter output rather than parsing `v2` as a stream
    // specifier (which fails with "Stream map 'v2' matches no streams").
    expect(args).toContain('-map');
    const mapIdx = args.indexOf('-map');
    expect(args[mapIdx + 1]).toBe('[v2]');
    expect(args[mapIdx + 3]).toBe('[a2]');
  });

  it('reads the duration from the promisified execFile result object', async () => {
    // Real Node resolves util.promisify(execFile) with { stdout, stderr };
    // the plain mock above resolves with the callback stdout string instead.
    mockExecFile.mockImplementation((...args: any[]) => {
      const callback = args[args.length - 1] as (
        err: Error | null,
        stdout: unknown,
        stderr: string,
      ) => void;
      const cmd = args[0] as string;
      if (cmd === 'ffprobe') {
        callback(null, { stdout: '10\n', stderr: '' }, '');
        return undefined as any;
      }
      callback(null, { stdout: '', stderr: '' }, '');
      return undefined as any;
    });
    mockUrlResponse(Buffer.alloc(1024));

    await mergeClips(
      [{ url: 'https://example.com/a.mp4' }, { url: 'https://example.com/b.mp4' }],
      [{ type: 'fade' }],
      'org1',
      mockStorageWithBuffer(Buffer.alloc(1024)),
      async (fileId) => ({ path: `/storage/${fileId}`, folderId: null, storageProviderId: null }),
    );

    const args = getFfmpegArgs();
    const filterComplex = args[args.indexOf('-filter_complex') + 1];
    expect(filterComplex).toContain(
      'xfade=transition=fade:duration=0.5:offset=9.5[v1]',
    );
  });

  it('substitutes generated silence when every clip is video-only', async () => {
    setExecFileMock(
      {
        [clipPath(0)]: 5,
        [clipPath(1)]: 4,
      },
      true,
      [clipPath(0), clipPath(1)],
    );
    mockUrlResponse(Buffer.alloc(1024));

    await mergeClips(
      [{ url: 'https://example.com/a.mp4' }, { url: 'https://example.com/b.mp4' }],
      [{ type: 'fade' }],
      'org1',
      mockStorageWithBuffer(Buffer.alloc(1024)),
      async (fileId) => ({ path: `/storage/${fileId}`, folderId: null, storageProviderId: null }),
    );

    const args = getFfmpegArgs();
    const filterComplex = args[args.indexOf('-filter_complex') + 1];

    expect(filterComplex).toContain(
      'anullsrc=r=48000:cl=stereo,atrim=end=5,asetpts=PTS-STARTPTS[sil0];',
    );
    expect(filterComplex).toContain(
      'anullsrc=r=48000:cl=stereo,atrim=end=4,asetpts=PTS-STARTPTS[sil1];',
    );
    expect(filterComplex).toContain('[sil0][sil1]acrossfade=d=0.5[a1]');
    expect(filterComplex).not.toMatch(/;;|;$/);
    expect(filterComplex).not.toContain('[0:a]');
    expect(filterComplex).not.toContain('[1:a]');

    const mapIdx = args.indexOf('-map');
    expect(args[mapIdx + 3]).toBe('[a1]');
  });

  it('mixes generated silence with audible clips', async () => {
    setExecFileMock(
      {
        [clipPath(0)]: 5,
        [clipPath(1)]: 4,
      },
      true,
      [clipPath(0)],
    );
    mockUrlResponse(Buffer.alloc(1024));

    await mergeClips(
      [{ url: 'https://example.com/a.mp4' }, { url: 'https://example.com/b.mp4' }],
      [{ type: 'fade' }],
      'org1',
      mockStorageWithBuffer(Buffer.alloc(1024)),
      async (fileId) => ({ path: `/storage/${fileId}`, folderId: null, storageProviderId: null }),
    );

    const args = getFfmpegArgs();
    const filterComplex = args[args.indexOf('-filter_complex') + 1];

    expect(filterComplex).toContain(
      'anullsrc=r=48000:cl=stereo,atrim=end=5,asetpts=PTS-STARTPTS[sil0];',
    );
    expect(filterComplex).toContain('[sil0][1:a]acrossfade=d=0.5[a1]');
    expect(filterComplex).not.toContain('[0:a]');
  });

  it('treats an unprobeable clip as audible so ffmpeg surfaces the real error', async () => {
    mockExecFile.mockImplementation((...args: any[]) => {
      const callback = args[args.length - 1] as (
        err: Error | null,
        stdout: string,
        stderr: string,
      ) => void;
      const cmd = args[0] as string;
      const cmdArgs = (args[1] ?? []) as string[];
      if (cmd === 'ffprobe') {
        const selectIdx = cmdArgs.indexOf('-select_streams');
        if (selectIdx !== -1 && cmdArgs[selectIdx + 1] === 'a') {
          callback(new Error('probe failed'), '', 'probe failed');
          return undefined as any;
        }
        const filePath = cmdArgs.find((a) => a.endsWith('.mp4')) || '';
        const durations: Record<string, number> = {
          [clipPath(0)]: 5,
          [clipPath(1)]: 4,
        };
        callback(null, String(durations[filePath] ?? 10), '');
        return undefined as any;
      }
      callback(null, '', '');
      return undefined as any;
    });
    mockUrlResponse(Buffer.alloc(1024));

    await mergeClips(
      [{ url: 'https://example.com/a.mp4' }, { url: 'https://example.com/b.mp4' }],
      [{ type: 'fade' }],
      'org1',
      mockStorageWithBuffer(Buffer.alloc(1024)),
      async (fileId) => ({ path: `/storage/${fileId}`, folderId: null, storageProviderId: null }),
    );

    const args = getFfmpegArgs();
    const filterComplex = args[args.indexOf('-filter_complex') + 1];

    expect(filterComplex).toContain('[0:a][1:a]acrossfade=d=0.5[a1]');
    expect(filterComplex).not.toContain('anullsrc');
  });

  it('substitutes silence for an audio-less clip between audible clips', async () => {
    setExecFileMock(
      {
        [clipPath(0)]: 5,
        [clipPath(1)]: 4,
        [clipPath(2)]: 6,
      },
      true,
      [clipPath(1)],
    );
    mockUrlResponse(Buffer.alloc(1024));

    await mergeClips(
      [
        { url: 'https://example.com/a.mp4' },
        { url: 'https://example.com/b.mp4' },
        { url: 'https://example.com/c.mp4' },
      ],
      [{ type: 'fade' }, { type: 'fade' }],
      'org1',
      mockStorageWithBuffer(Buffer.alloc(1024)),
      async (fileId) => ({ path: `/storage/${fileId}`, folderId: null, storageProviderId: null }),
    );

    const args = getFfmpegArgs();
    const filterComplex = args[args.indexOf('-filter_complex') + 1];

    expect(filterComplex).toContain(
      'anullsrc=r=48000:cl=stereo,atrim=end=4,asetpts=PTS-STARTPTS[sil1];',
    );
    expect(filterComplex).toContain('[0:a][sil1]acrossfade=d=0.5[a1];');
    expect(filterComplex).toContain('[a1][2:a]acrossfade=d=0.5[a2]');
    expect(filterComplex).not.toContain('[1:a]');
  });

  it('applies custom transition type and duration', async () => {
    setExecFileMock({
      [clipPath(0)]: 10,
      [clipPath(1)]: 10,
    });
    mockUrlResponse(Buffer.alloc(1024));

    await mergeClips(
      [
        { url: 'https://example.com/a.mp4' },
        { url: 'https://example.com/b.mp4' },
      ],
      [{ type: 'xfade-wipe', duration: 1 }],
      'org1',
      mockStorageWithBuffer(Buffer.alloc(1024)),
      async (fileId) => ({ path: `/storage/${fileId}`, storageProviderId: null }),
    );

    const args = getFfmpegArgs();
    const filterIdx = args.indexOf('-filter_complex');
    const filterComplex = args[filterIdx + 1];

    expect(filterComplex).toContain('[0:v][1:v]xfade=transition=wiperight:duration=1:offset=9[v1];');
    expect(filterComplex).toContain('[0:a][1:a]acrossfade=d=1[a1]');
    expect(filterComplex.endsWith(';')).toBe(false);
  });

  it('falls back to fade for unknown transition types', async () => {
    setExecFileMock({
      [clipPath(0)]: 10,
      [clipPath(1)]: 10,
    });
    mockUrlResponse(Buffer.alloc(1024));

    await mergeClips(
      [
        { url: 'https://example.com/a.mp4' },
        { url: 'https://example.com/b.mp4' },
      ],
      [{ type: 'unknown-effect' }],
      'org1',
      mockStorageWithBuffer(Buffer.alloc(1024)),
      async (fileId) => ({ path: `/storage/${fileId}`, storageProviderId: null }),
    );

    const args = getFfmpegArgs();
    const filterIdx = args.indexOf('-filter_complex');
    const filterComplex = args[filterIdx + 1];

    expect(filterComplex).toContain('xfade=transition=fade');
  });

  it('fetches external URL clips via safeFetch', async () => {
    setExecFileMock();
    mockUrlResponse(Buffer.alloc(1024));

    await mergeClips(
      [{ url: 'https://cdn.example.com/video.mp4' }],
      [],
      'org1',
      mockStorageWithBuffer(Buffer.alloc(1024)),
      async (fileId) => ({ path: `/storage/${fileId}`, storageProviderId: null }),
    );

    expect(mockSafeFetch).toHaveBeenCalledWith('https://cdn.example.com/video.mp4');
  });

  it('reads fileId clips through the storage adapter of the file folder', async () => {
    setExecFileMock();
    const storage = mockStorageWithBuffer(Buffer.alloc(1024));

    await mergeClips(
      [{ fileId: 'file-123' }],
      [],
      'org1',
      storage,
      async (fileId) => ({ path: `/storage/${fileId}`, storageProviderId: 'r2-1' }),
    );

    expect(storage.resolveAdapterForFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/storage/file-123', storageProviderId: 'r2-1' }),
      'org1'
    );
    const { adapter } = await storage.resolveAdapterForFile.mock.results[0].value;
    expect(adapter.readFile).toHaveBeenCalledWith('/storage/file-123');
  });

  it('reads a stored clip through the adapter stream bounded by its metadata', async () => {
    setExecFileMock();
    const readFile = vi.fn();
    const readFileStream = vi.fn().mockResolvedValue(streamOf([Buffer.alloc(1024)]).body);
    const storage = {
      resolveAdapterForFile: vi.fn().mockResolvedValue({
        adapter: { readFile, readFileStream },
        configId: null,
      }),
    } as any;

    await mergeClips(
      [{ fileId: 'file-123' }],
      [],
      'org1',
      storage,
      async () => ({
        path: '/storage/file-123',
        folderId: null,
        storageProviderId: null,
        fileSize: 1024,
      }),
    );

    expect(readFileStream).toHaveBeenCalledWith('/storage/file-123');
    expect(readFile).not.toHaveBeenCalled();
  });

  it('rejects a stored clip whose metadata exceeds the per-clip cap before reading it', async () => {
    const readFile = vi.fn();
    const readFileStream = vi.fn();
    const storage = {
      resolveAdapterForFile: vi.fn().mockResolvedValue({
        adapter: { readFile, readFileStream },
        configId: null,
      }),
    } as any;

    await expect(
      mergeClips(
        [{ fileId: 'huge-file' }],
        [],
        'org1',
        storage,
        async () => ({
          path: '/storage/huge.mp4',
          folderId: null,
          storageProviderId: null,
          fileSize: MAX_CLIP_SIZE + 1,
        }),
      ),
    ).rejects.toThrow('Clip 1 exceeds 500 MB limit');

    expect(readFileStream).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(storage.resolveAdapterForFile).not.toHaveBeenCalled();
  });

  it('rejects a stored clip whose metadata exceeds the remaining aggregate budget', async () => {
    let call = 0;
    mockSafeFetch.mockImplementation(async () =>
      buildUrlResponse(
        lazyStream(call++ === 0 ? 400 * 1024 * 1024 : 200 * 1024 * 1024),
      ),
    );
    const readFile = vi.fn();
    const readFileStream = vi.fn();
    const storage = {
      resolveAdapterForFile: vi.fn().mockResolvedValue({
        adapter: { readFile, readFileStream },
        configId: null,
      }),
    } as any;

    await expect(
      mergeClips(
        [
          { url: 'https://example.com/a.mp4' },
          { url: 'https://example.com/b.mp4' },
          { fileId: 'remaining-file' },
        ],
        [],
        'org1',
        storage,
        async () => ({
          path: '/storage/remaining.mp4',
          folderId: null,
          storageProviderId: null,
          // Under the 500 MB per-clip cap but over the ~424 MB remaining.
          fileSize: 450 * 1024 * 1024,
        }),
      ),
    ).rejects.toThrow('Total clip size exceeds 1 GB limit');

    expect(readFileStream).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(storage.resolveAdapterForFile).not.toHaveBeenCalled();
  }, 20_000);

  it('bounds a stored clip read when fileSize metadata is stale', async () => {
    const lazy = lazyDestroyableStream(MAX_CLIP_SIZE * 2);
    const readFile = vi.fn();
    const readFileStream = vi.fn().mockResolvedValue(lazy.body);
    const storage = {
      resolveAdapterForFile: vi.fn().mockResolvedValue({
        adapter: { readFile, readFileStream },
        configId: null,
      }),
    } as any;

    await expect(
      mergeClips(
        [{ fileId: 'stale-file' }],
        [],
        'org1',
        storage,
        async () => ({
          path: '/storage/stale.mp4',
          folderId: null,
          storageProviderId: null,
          fileSize: 1024,
        }),
      ),
    ).rejects.toThrow('Clip 1 exceeds 500 MB limit');

    expect(readFile).not.toHaveBeenCalled();
    expect(lazy.bytesRead()).toBeLessThanOrEqual(MAX_CLIP_SIZE + CHUNK_SIZE);
    expect(lazy.bytesRead()).toBeLessThan(MAX_CLIP_SIZE * 2);
    expect(lazy.destroy).toHaveBeenCalled();
  });

  it('falls back to base storage only for fileId clips with no provider', async () => {
    setExecFileMock();
    const storage = mockStorageWithBuffer(Buffer.alloc(1024));

    await mergeClips(
      [{ fileId: 'file-123' }],
      [],
      'org1',
      storage,
      async () => ({ path: '/storage/file-123', folderId: null, storageProviderId: null }),
    );

    expect(storage.resolveAdapterForFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/storage/file-123' }),
      'org1'
    );
  });

  it('reads clips from different storage providers through their own adapters', async () => {
    setExecFileMock();
    const mountedAdapter = {
      readFile: vi.fn().mockResolvedValue(Buffer.alloc(1024)),
    };
    const baseAdapter = {
      readFile: vi.fn().mockResolvedValue(Buffer.alloc(1024)),
    };
    const storage = {
      resolveAdapterForFile: vi.fn(async (file: { storageProviderId?: string | null }) =>
        file.storageProviderId === 'provider-mounted'
          ? { adapter: mountedAdapter, configId: 'provider-mounted' }
          : { adapter: baseAdapter, configId: null },
      ),
    } as any;

    await mergeClips(
      [{ fileId: 'mounted-file' }, { fileId: 'base-file' }],
      [{ type: 'fade' }],
      'org1',
      storage,
      async (fileId) =>
        fileId === 'mounted-file'
          ? { path: 'org-mount/clip.mp4', storageProviderId: 'provider-mounted' }
          : { path: 'uploads/clip.mp4', storageProviderId: null },
    );

    expect(storage.resolveAdapterForFile).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ storageProviderId: 'provider-mounted' }),
      'org1',
    );
    expect(storage.resolveAdapterForFile).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ storageProviderId: null }),
      'org1',
    );
    expect(mountedAdapter.readFile).toHaveBeenCalledWith('org-mount/clip.mp4');
    expect(baseAdapter.readFile).toHaveBeenCalledWith('uploads/clip.mp4');
  });

  it('enforces the 6-clip limit', async () => {
    await expect(
      mergeClips(
        Array.from({ length: 7 }, (_, i) => ({ url: `https://example.com/${i}.mp4` })),
        [],
        'org1',
        mockStorageWithBuffer(Buffer.alloc(1024)),
        async (fileId) => ({ path: `/storage/${fileId}`, storageProviderId: null }),
      ),
    ).rejects.toThrow('Maximum 6 clips allowed');
  });

  it('enforces the per-clip 500 MB limit while streaming the body', async () => {
    const stream = lazyStream(MAX_CLIP_SIZE * 2);
    const response = mockUrlResponse(stream);

    await expect(
      mergeClips(
        [{ url: 'https://example.com/big.mp4' }],
        [],
        'org1',
        mockStorageWithBuffer(Buffer.alloc(1024)),
        async (fileId) => ({ path: `/storage/${fileId}`, folderId: null, storageProviderId: null }),
      ),
    ).rejects.toThrow('Clip 1 exceeds 500 MB limit');

    // The transfer was cancelled at the ceiling; the rest of the 1 GB body was
    // never read into memory and arrayBuffer() was never called.
    expect(response.arrayBuffer).not.toHaveBeenCalled();
    expect(stream.bytesRead()).toBeLessThanOrEqual(MAX_CLIP_SIZE + CHUNK_SIZE);
    expect(stream.bytesRead()).toBeLessThan(MAX_CLIP_SIZE * 2);
  });

  it('rejects a declared content-length over the cap without reading the body', async () => {
    const stream = lazyStream(1024);
    const response = mockUrlResponse(stream, {
      'content-length': String(MAX_CLIP_SIZE + 1),
    });

    await expect(
      mergeClips(
        [{ url: 'https://example.com/big.mp4' }],
        [],
        'org1',
        mockStorageWithBuffer(Buffer.alloc(1024)),
        async (fileId) => ({ path: `/storage/${fileId}`, storageProviderId: null }),
      ),
    ).rejects.toThrow('Clip 1 exceeds 500 MB limit');

    expect(stream.bytesRead()).toBe(0);
    expect(response.arrayBuffer).not.toHaveBeenCalled();
  });

  it('enforces the total 1 GB limit mid-download', async () => {
    // Fresh stream per request so each clip body is consumable independently.
    mockSafeFetch.mockImplementation(async () =>
      buildUrlResponse(lazyStream(400 * 1024 * 1024)),
    );

    await expect(
      mergeClips(
        [
          { url: 'https://example.com/a.mp4' },
          { url: 'https://example.com/b.mp4' },
          { url: 'https://example.com/c.mp4' },
        ],
        [],
        'org1',
        mockStorageWithBuffer(Buffer.alloc(1024)),
        async (fileId) => ({ path: `/storage/${fileId}`, storageProviderId: null }),
      ),
    ).rejects.toThrow('Total clip size exceeds 1 GB limit');
    // Real streaming of ~1 GB of synthetic chunks takes longer than the default
    // 5 s budget.
  }, 20_000);

  it('cleans up temp files even when ffmpeg fails', async () => {
    setExecFileMock(
      {
        [clipPath(0)]: 5,
        [clipPath(1)]: 5,
      },
      false,
    );
    mockUrlResponse(Buffer.alloc(1024));

    await expect(
      mergeClips(
        [
          { url: 'https://example.com/a.mp4' },
          { url: 'https://example.com/b.mp4' },
        ],
        [{ type: 'fade' }],
        'org1',
        mockStorageWithBuffer(Buffer.alloc(1024)),
        async (fileId) => ({ path: `/storage/${fileId}`, storageProviderId: null }),
      ),
    ).rejects.toThrow('ffmpeg failed');

    // Cleanup is now a single recursive rm of the work dir (covers every temp file).
    expect(mockRm).toHaveBeenCalledWith(WORK_DIR, { recursive: true, force: true });
  });

  it('throws when duration cannot be determined', async () => {
    mockExecFile.mockImplementation((...args: any[]) => {
      const callback = args[args.length - 1] as (
        err: Error | null,
        stdout: string,
        stderr: string,
      ) => void;
      const cmd = args[0] as string;
      if (cmd === 'ffprobe') {
        callback(null, 'N/A', '');
        return undefined as any;
      }
      callback(new Error('unexpected'), '', '');
      return undefined as any;
    });
    mockUrlResponse(Buffer.alloc(1024));

    await expect(
      mergeClips(
        [
          { url: 'https://example.com/a.mp4' },
          { url: 'https://example.com/b.mp4' },
        ],
        [{ type: 'fade' }],
        'org1',
        mockStorageWithBuffer(Buffer.alloc(1024)),
        async (fileId) => ({ path: `/storage/${fileId}`, storageProviderId: null }),
      ),
    ).rejects.toThrow('Could not determine duration');
  });
});

describe('mergeLocalFiles deadline cancellation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFile.mockReset();
    mockSafeFetch.mockReset();
    mockWriteFile.mockResolvedValue(undefined);
    mockReadFile.mockResolvedValue(Buffer.from('clip'));
    mockExecFileChild = undefined;
  });

  it('forwards the render deadline signal to every ffmpeg/ffprobe child', async () => {
    setExecFileMock({ [clipPath(0)]: 5, [clipPath(1)]: 5 });
    mockUrlResponse(Buffer.alloc(1024));
    const controller = new AbortController();

    await mergeClips(
      [{ url: 'https://example.com/a.mp4' }, { url: 'https://example.com/b.mp4' }],
      [{ type: 'fade' }],
      'org1',
      mockStorageWithBuffer(Buffer.alloc(1024)),
      async (fileId) => `/storage/${fileId}`,
      controller.signal,
    );

    expect(mockExecFile.mock.calls.length).toBeGreaterThan(0);
    for (const call of mockExecFile.mock.calls) {
      expect(call[2]).toEqual({ signal: controller.signal });
    }
  });

  it('rejects before spawning any child when the deadline already fired', async () => {
    const controller = new AbortController();
    controller.abort(new Error('render deadline'));

    await expect(
      mergeLocalFiles(
        [{ path: clipPath(0) }],
        [],
        WORK_DIR,
        `${WORK_DIR}/output.mp4`,
        controller.signal,
      ),
    ).rejects.toThrow('render deadline');
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('SIGKILLs an in-flight child when the deadline fires', async () => {
    const kill = vi.fn().mockReturnValue(true);
    mockExecFileChild = { kill };
    // Leave the child running until the abort listener rejects it.
    mockExecFile.mockImplementation(() => undefined);

    const controller = new AbortController();
    const merge = mergeLocalFiles(
      [{ path: clipPath(0) }],
      [],
      WORK_DIR,
      `${WORK_DIR}/output.mp4`,
      controller.signal,
    );
    await vi.waitFor(() => expect(mockExecFile).toHaveBeenCalledTimes(1));

    controller.abort(new Error('render deadline'));

    await expect(merge).rejects.toThrow('render deadline');
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });
});
