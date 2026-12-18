import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import {
  VideoSegmentTransformService,
  MAX_SEGMENT_SPAN_MS,
  MAX_SOURCE_BYTES,
} from './video-segment-transform.service';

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
  existsSync: () => false,
}));

vi.mock('child_process', () => ({
  spawn: (...args: any[]) => mockSpawn(...args),
}));

const fakeSegmentBuffer = Buffer.from('fake-segment-mp4-bytes');

function makeFfmpegProcess(exitCode: number, stderrText = '') {
  return {
    stderr: {
      on: (event: string, cb: (d: Buffer) => void) => {
        if (event === 'data' && stderrText) setTimeout(() => cb(Buffer.from(stderrText)), 0);
      },
    },
    on: (event: string, cb: (...args: any[]) => void) => {
      if (event === 'close') setTimeout(() => cb(exitCode), 0);
    },
  };
}

// Probe (`ffmpeg -i <src>`) exits 1 with the container dump on stderr; the trim
// invocation carries -ss/-t and exits 0.
function mockFfmpeg(durationStderr: string) {
  mockSpawn.mockImplementation((_bin: string, args: string[]) =>
    args.includes('-ss') ? makeFfmpegProcess(0) : makeFfmpegProcess(1, durationStderr),
  );
}

function makeService() {
  const aiDefaults = {
    videoToVideo: vi.fn().mockResolvedValue('job-1'),
  };
  const lifecycle = {
    storeInputArtifact: vi.fn().mockResolvedValue({
      mediaId: 'media-1',
      path: 'https://cdn.example.com/uploads/segment.mp4',
      fileSize: fakeSegmentBuffer.length,
    }),
  };
  const storage = {
    resolveAdapterForFolder: vi.fn(),
    resolveAdapterForFile: vi.fn(),
    getLocalAdapterForOrg: vi.fn(),
  };
  const fileService = {
    getFileByPath: vi.fn().mockResolvedValue(null),
    deleteFile: vi.fn().mockResolvedValue(undefined),
  };

  return {
    service: new VideoSegmentTransformService(
      aiDefaults as never,
      lifecycle as never,
      storage as never,
      fileService as never,
    ),
    mocks: { aiDefaults, lifecycle, storage, fileService },
  };
}

describe('VideoSegmentTransformService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSafeFetch.mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => Buffer.from('fake-source-mp4-bytes').buffer,
      headers: {
        get: (name: string) =>
          name === 'content-type' ? 'video/mp4' : null,
      },
    });
    mockMkdtempSync.mockReturnValue('/tmp/postmill-segment-xxx');
    mockReadFileSync.mockReturnValue(fakeSegmentBuffer);
    mockFfmpeg('Input #0, mov,mp4\n  Duration: 00:00:10.00, start: 0.000000\n  Stream #0:0: Video');
  });

  it('rejects trimEndMs <= trimStartMs before touching the network', async () => {
    const { service } = makeService();
    await expect(
      service.transformSegment('org-1', {
        videoUrl: 'https://example.com/v.mp4',
        prompt: 'p',
        trimStartMs: 2000,
        trimEndMs: 2000,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it('rejects a span beyond the 30s cap', async () => {
    const { service } = makeService();
    await expect(
      service.transformSegment('org-1', {
        videoUrl: 'https://example.com/v.mp4',
        prompt: 'p',
        trimStartMs: 0,
        trimEndMs: MAX_SEGMENT_SPAN_MS + 1,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it('rejects a window fully outside the probed source duration', async () => {
    const { service } = makeService();
    await expect(
      service.transformSegment('org-1', {
        videoUrl: 'https://example.com/v.mp4',
        prompt: 'p',
        trimStartMs: 9500,
        trimEndMs: 12000, // clamps to 10000 — inside, but…
      }),
    ).resolves.toBe('job-1');

    mockFfmpeg('  Duration: 00:00:05.00, start: 0.000000\n');
    await expect(
      service.transformSegment('org-1', {
        videoUrl: 'https://example.com/v.mp4',
        prompt: 'p',
        trimStartMs: 6000,
        trimEndMs: 8000,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('re-encodes the trim (never stream-copies) and transforms the stored segment URL', async () => {
    const { service, mocks } = makeService();
    const result = await service.transformSegment('org-1', {
      videoUrl: 'https://example.com/v.mp4',
      prompt: 'make it anime',
      trimStartMs: 2000,
      trimEndMs: 5000,
      userId: 'user-1',
    });

    expect(result).toBe('job-1');

    const trimArgs = mockSpawn.mock.calls.find(([, args]) => (args as string[]).includes('-ss'))?.[1] as string[];
    expect(trimArgs).toContain('-c:v');
    expect(trimArgs).toContain('libx264');
    expect(trimArgs).not.toContain('copy');
    expect(trimArgs[trimArgs.indexOf('-ss') + 1]).toBe('2.000');
    expect(trimArgs[trimArgs.indexOf('-t') + 1]).toBe('3.000');

    expect(mocks.lifecycle.storeInputArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1', mime: 'video/mp4' }),
    );
    expect(mocks.aiDefaults.videoToVideo).toHaveBeenCalledWith(
      'org-1',
      'make it anime',
      'https://cdn.example.com/uploads/segment.mp4',
      { userId: 'user-1' },
    );
    expect(mockRmSync).toHaveBeenCalled();
  });

  it('threads options.userId to videoToVideo for trimmed and whole-source paths', async () => {
    const { service, mocks } = makeService();

    await service.transformSegment('org-1', {
      videoUrl: 'https://example.com/v.mp4',
      prompt: 'make it anime',
      trimStartMs: 2000,
      trimEndMs: 5000,
      userId: 'user-1',
    });
    expect(mocks.aiDefaults.videoToVideo).toHaveBeenLastCalledWith(
      'org-1',
      'make it anime',
      'https://cdn.example.com/uploads/segment.mp4',
      expect.objectContaining({ userId: 'user-1' }),
    );

    await service.transformSegment('org-1', {
      videoUrl: 'https://example.com/v.mp4',
      prompt: 'whole clip',
      trimStartMs: 0,
      trimEndMs: 10000,
      userId: 'user-1',
    });
    expect(mocks.aiDefaults.videoToVideo).toHaveBeenLastCalledWith(
      'org-1',
      'whole clip',
      'https://example.com/v.mp4',
      expect.objectContaining({ userId: 'user-1' }),
    );
  });

  it('threads the design target source fingerprint through both transform paths', async () => {
    const { service, mocks } = makeService();
    const designId = 'design-1';
    const designTarget = {
      kind: 'segment' as const,
      outputIndex: 0,
      trackId: 'track-1',
      clipId: 'clip-1',
      sourceFingerprint: '0123456789abcdef',
      sourceSrc: '/uploads/clip.mp4',
      sourceFileId: 'file-1',
    };

    await service.transformSegment('org-1', {
      videoUrl: 'https://example.com/v.mp4',
      prompt: 'trimmed',
      trimStartMs: 2000,
      trimEndMs: 5000,
      userId: 'user-1',
      designId,
      designTarget,
    });
    expect(mocks.aiDefaults.videoToVideo).toHaveBeenLastCalledWith(
      'org-1',
      'trimmed',
      'https://cdn.example.com/uploads/segment.mp4',
      { userId: 'user-1', designId, designTarget },
    );

    await service.transformSegment('org-1', {
      videoUrl: 'https://example.com/v.mp4',
      prompt: 'whole',
      trimStartMs: 0,
      trimEndMs: 10000,
      userId: 'user-1',
      designId,
      designTarget,
    });
    expect(mocks.aiDefaults.videoToVideo).toHaveBeenLastCalledWith(
      'org-1',
      'whole',
      'https://example.com/v.mp4',
      { userId: 'user-1', designId, designTarget },
    );
  });

  it('clamps trimEndMs to the probed duration', async () => {
    const { service } = makeService();
    await service.transformSegment('org-1', {
      videoUrl: 'https://example.com/v.mp4',
      prompt: 'p',
      trimStartMs: 1000,
      trimEndMs: 31000, // clamps to 10000
    });
    const trimArgs = mockSpawn.mock.calls.find(([, args]) => (args as string[]).includes('-ss'))?.[1] as string[];
    expect(trimArgs[trimArgs.indexOf('-t') + 1]).toBe('9.000');
  });

  it('passes the original URL straight to video-to-video when the window covers the whole source', async () => {
    const { service, mocks } = makeService();
    await service.transformSegment('org-1', {
      videoUrl: 'https://example.com/v.mp4',
      prompt: 'p',
      trimStartMs: 0,
      trimEndMs: 10000,
      userId: 'user-1',
    });
    expect(mocks.lifecycle.storeInputArtifact).not.toHaveBeenCalled();
    expect(mocks.aiDefaults.videoToVideo).toHaveBeenCalledWith(
      'org-1',
      'p',
      'https://example.com/v.mp4',
      { userId: 'user-1' },
    );
  });

  it('deletes the stored intermediate segment when video-to-video throws', async () => {
    const { service, mocks } = makeService();
    mocks.aiDefaults.videoToVideo.mockRejectedValue(new Error('No media provider configured'));

    await expect(
      service.transformSegment('org-1', {
        videoUrl: 'https://example.com/v.mp4',
        prompt: 'p',
        trimStartMs: 2000,
        trimEndMs: 5000,
      }),
    ).rejects.toThrow('No media provider configured');

    expect(mocks.lifecycle.storeInputArtifact).toHaveBeenCalled();
    expect(mocks.fileService.deleteFile).toHaveBeenCalledWith('org-1', 'media-1');
  });

  it('still surfaces the transform error when cleanup of the segment fails', async () => {
    const { service, mocks } = makeService();
    mocks.aiDefaults.videoToVideo.mockRejectedValue(new Error('No media provider configured'));
    mocks.fileService.deleteFile.mockRejectedValue(new Error('storage unavailable'));

    await expect(
      service.transformSegment('org-1', {
        videoUrl: 'https://example.com/v.mp4',
        prompt: 'p',
        trimStartMs: 2000,
        trimEndMs: 5000,
      }),
    ).rejects.toThrow('No media provider configured');

    expect(mocks.fileService.deleteFile).toHaveBeenCalledWith('org-1', 'media-1');
  });

  it('reads org-storage files through the storage adapter instead of safeFetch', async () => {
    const { service, mocks } = makeService();
    const adapter = { readFile: vi.fn().mockResolvedValue(Buffer.from('stored-video')) };
    mocks.fileService.getFileByPath.mockResolvedValue({ path: '/uploads/v.mp4', folderId: null });
    mocks.storage.resolveAdapterForFile.mockResolvedValue({ adapter, configId: null });

    await service.transformSegment('org-1', {
      videoUrl: 'https://app.postmill.ai/uploads/v.mp4',
      prompt: 'p',
      trimStartMs: 1000,
      trimEndMs: 4000,
    });

    expect(adapter.readFile).toHaveBeenCalledWith('/uploads/v.mp4');
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it('redacts signed source URLs from download failures', async () => {
    const { service } = makeService();
    mockSafeFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      headers: { get: () => null },
    });

    const error = await service
      .transformSegment('org-1', {
        videoUrl:
          'https://user:pass@cdn.example.com/video.mp4?X-Amz-Signature=secret&X-Amz-Credential=key#frag',
        prompt: 'p',
        trimStartMs: 1000,
        trimEndMs: 4000,
      })
      .catch((err: Error) => err);

    expect(error.message).toBe('Video download failed (403) from https://cdn.example.com');
    expect(error.message).not.toContain('secret');
    expect(error.message).not.toContain('user:pass');
  });

  it('rejects an oversized stored File from its metadata before reading any bytes', async () => {
    const { service, mocks } = makeService();
    mocks.fileService.getFileByPath.mockResolvedValue({
      path: '/uploads/v.mp4',
      fileSize: MAX_SOURCE_BYTES + 1,
      folderId: null,
    });

    await expect(
      service.transformSegment('org-1', {
        videoUrl: 'https://app.postmill.ai/uploads/v.mp4',
        prompt: 'p',
        trimStartMs: 1000,
        trimEndMs: 4000,
      }),
    ).rejects.toThrow('Source video exceeds the size limit');

    expect(mocks.storage.resolveAdapterForFile).not.toHaveBeenCalled();
    expect(mockSafeFetch).not.toHaveBeenCalled();
    expect(mocks.lifecycle.storeInputArtifact).not.toHaveBeenCalled();
  });

  it('backstops an oversized stored File when fileSize metadata is stale or zero', async () => {
    const { service, mocks } = makeService();
    const adapter = { readFile: vi.fn().mockResolvedValue({ length: MAX_SOURCE_BYTES + 1 }) };
    mocks.fileService.getFileByPath.mockResolvedValue({
      path: '/uploads/v.mp4',
      fileSize: 0,
      folderId: null,
    });
    mocks.storage.resolveAdapterForFile.mockResolvedValue({ adapter, configId: null });

    await expect(
      service.transformSegment('org-1', {
        videoUrl: 'https://app.postmill.ai/uploads/v.mp4',
        prompt: 'p',
        trimStartMs: 1000,
        trimEndMs: 4000,
      }),
    ).rejects.toThrow('Source video exceeds the size limit');

    expect(adapter.readFile).toHaveBeenCalledTimes(1);
    expect(mockSafeFetch).not.toHaveBeenCalled();
    expect(mocks.lifecycle.storeInputArtifact).not.toHaveBeenCalled();
  });
});
