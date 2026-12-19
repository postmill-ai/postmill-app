import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Capture the filter_complex graph handed to ffmpeg and fake a successful run.
const spawnCalls: { args: string[] }[] = [];
const spawnProcs: any[] = [];
// When true the next spawned child never closes on its own, so an abort test
// controls exactly how the child settles.
let holdSpawn = false;
vi.mock('child_process', () => ({
  spawn: (bin: string, args: string[]) => {
    spawnCalls.push({ args });
    const proc = new EventEmitter() as any;
    proc.stderr = new EventEmitter();
    proc.kill = vi.fn();
    spawnProcs.push(proc);
    if (!holdSpawn) queueMicrotask(() => proc.emit('close', 0));
    return proc;
  },
}));

const mockSafeFetch = vi.hoisted(() => vi.fn());
const mockWriteFileSync = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: unknown[]) => mockSafeFetch(...args),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    writeFileSync: (...args: unknown[]) => mockWriteFileSync(...args),
  };
});

import {
  FfmpegVideoEncoderService,
  atempoChain,
  MAX_AUDIO_SOURCE_BYTES,
  ffmpegErrorDetail,
  posterCaptureFrameNumber,
  posterSeekSeconds,
  runFfmpeg,
} from './ffmpeg-video-encoder.service';

// `encode()` keeps its private mkdtemp work dir on success for the caller. A
// test that ignores the result must not leak a `postmill-render-*` directory
// into the OS temp dir, so collect the dirs and remove them after each test
// (mirrors the video-render spec's cleanup).
const encodeTmpDirs: string[] = [];
async function encodeTracked(
  service: FfmpegVideoEncoderService,
  output: any,
  options?: any,
) {
  const result = await service.encode(output, options);
  encodeTmpDirs.push(path.dirname(result.videoPath));
  return result;
}

afterEach(() => {
  for (const dir of encodeTmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('poster frame selection', () => {
  it('retains the legacy midpoint when posterTimeMs is absent', () => {
    expect(posterSeekSeconds(5000)).toBe(2.5);
    expect(posterCaptureFrameNumber(3000, 12)).toBe(18);
  });

  it('seeks to the selected timestamp for encoded video and GIF posters', () => {
    expect(posterSeekSeconds(5000, 1250)).toBe(1.25);
    expect(posterSeekSeconds(5000, 0)).toBe(0);
    expect(posterSeekSeconds(5000, 5000)).toBe(4.999);
  });

  it('chooses the nearest captured animated-WebP frame and clamps to the capture', () => {
    expect(posterCaptureFrameNumber(3000, 12, 1000)).toBe(13);
    expect(posterCaptureFrameNumber(3000, 12, 1050)).toBe(14);
    expect(posterCaptureFrameNumber(3000, 12, 0)).toBe(1);
    expect(posterCaptureFrameNumber(3000, 12, 3000)).toBe(36);
  });
});

describe('ffmpegErrorDetail', () => {
  it('retains the encoder root cause instead of the generic final failure', () => {
    const stderr = [
      '[libx264 @ 0x123] width not divisible by 2 (605x1075)',
      'Error initializing output stream 0:0 -- Error while opening encoder for output stream #0:0',
      '[vf#0:0 @ 0x456] Error sending frames to consumers: Generic error in an external library',
      'Conversion failed!',
    ].join('\n');

    expect(ffmpegErrorDetail(stderr)).toBe('[libx264 @ 0x123] width not divisible by 2 (605x1075)');
  });

  it('falls back to a bounded stderr tail when no known root cause is present', () => {
    expect(ffmpegErrorDetail(`prefix\n${'x'.repeat(1000)}`)).toHaveLength(800);
  });
});

describe('atempoChain', () => {
  it('keeps a single filter inside the supported atempo range', () => {
    expect(atempoChain(0.5)).toEqual([0.5]);
    expect(atempoChain(1.5)).toEqual([1.5]);
    expect(atempoChain(2)).toEqual([2]);
  });

  it('chains fast and slow tempos with every filter inside 0.5–2', () => {
    for (const tempo of [0.1, 0.25, 3, 10]) {
      const chain = atempoChain(tempo);
      expect(chain.length).toBeLessThanOrEqual(8);
      expect(chain.every((v) => v >= 0.5 && v <= 2)).toBe(true);
      expect(chain.reduce((acc, v) => acc * v, 1)).toBeCloseTo(tempo, 10);
    }
  });

  it.each([
    -1,
    -0.5,
    0,
    Number.NEGATIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.NaN,
  ])('rejects an invalid tempo (%s) instead of looping forever', (tempo) => {
    expect(() => atempoChain(tempo)).toThrow(/Invalid audio tempo|too many/);
  });
});

describe('FfmpegVideoEncoderService.mixAudio filter graph', () => {
  beforeEach(() => {
    spawnCalls.length = 0;
  });

  const output: any = {
    width: 1080,
    height: 1080,
    fps: 30,
    durationMs: 12685,
    tracks: [
      {
        type: 'video',
        gain: 1,
        clips: [
          {
            id: 'clip-1',
            startMs: 0,
            endMs: 12685,
            src: 'https://example.com/uploads/clip.mp4',
          },
        ],
      },
    ],
  };

  it('never emits an empty filter (no comma before output pad labels)', async () => {
    const service = new FfmpegVideoEncoderService();
    // Skip the probe: mixAudio only needs a numeric duration back.
    vi.spyOn(service as any, 'getAudioDurationMs').mockResolvedValue(12685);
    // Skip the actual download write.
    vi.spyOn(service as any, 'downloadAudio').mockResolvedValue('/tmp/fake.mp4');

    await service.mixAudio(output, '/tmp');

    const mixCall = spawnCalls.find((c) => c.args.includes('-filter_complex'));
    expect(mixCall).toBeTruthy();
    const graph = mixCall!.args[mixCall!.args.indexOf('-filter_complex') + 1];
    // Regression: `filter,[label]` parses as an empty filter -> ffmpeg aborts
    // with "No such filter: ''". Output pad labels terminate the chain with
    // no separator.
    expect(graph).not.toMatch(',\s*\[');
    expect(graph).toContain('[p0]');
    expect(graph).toContain('[outa]');
  });

  it('rejects a negative clip speed instead of building an unbounded atempo chain', async () => {
    const service = new FfmpegVideoEncoderService();
    vi.spyOn(service as any, 'getAudioDurationMs').mockResolvedValue(60000);
    vi.spyOn(service as any, 'downloadAudio').mockResolvedValue('/tmp/fake.mp4');

    await expect(
      service.mixAudio(
        {
          ...output,
          tracks: [
            {
              type: 'audio',
              gain: 1,
              clips: [
                {
                  id: 'clip-negative',
                  startMs: 0,
                  endMs: 5000,
                  src: 'https://example.com/a.mp3',
                  speed: -1,
                },
              ],
            },
          ],
        },
        '/tmp',
      ),
    ).rejects.toThrow(/Invalid audio tempo -1/);
  });

  it('encode() places the audio input before any output options', async () => {
    const frameCapture = { captureFrames: vi.fn().mockResolvedValue(381) };
    const service = new FfmpegVideoEncoderService(frameCapture as any);
    vi.spyOn(service as any, 'mixAudio').mockResolvedValue('/tmp/mixed-audio.wav');

    await encodeTracked(service, output, { fps: 30, format: 'mp4' });

    // Find the final mux call: the one whose inputs are the frame pattern.
    const muxCall = spawnCalls.find((c) =>
      c.args.some((a) => a.includes('frame-%05d')),
    );
    expect(muxCall).toBeTruthy();
    const args = muxCall!.args;
    const audioInputIdx = args.indexOf('/tmp/mixed-audio.wav');
    expect(audioInputIdx).toBeGreaterThan(-1);
    expect(args[audioInputIdx - 1]).toBe('-i');
    // Regression: output options before the audio `-i` are parsed as INPUT
    // options for the wav -> "Error parsing options for input file".
    const cvIdx = args.indexOf('-c:v');
    expect(cvIdx).toBeGreaterThan(audioInputIdx);
    const caIdx = args.indexOf('-c:a');
    expect(caIdx).toBeGreaterThan(audioInputIdx);
  });

  it('passes the selected timestamp to poster extraction', async () => {
    const frameCapture = { captureFrames: vi.fn().mockResolvedValue(30) };
    const service = new FfmpegVideoEncoderService(frameCapture as any);
    vi.spyOn(service as any, 'mixAudio').mockResolvedValue(null);

    await encodeTracked(service, output, { fps: 30, format: 'mp4', posterTimeMs: 1250 });

    const posterCall = spawnCalls[spawnCalls.length - 1];
    expect(posterCall.args[posterCall.args.indexOf('-ss') + 1]).toBe('1.25');
  });

  it('extracts animated-WebP posters from the nearest captured frame', async () => {
    const frameCapture = { captureFrames: vi.fn().mockResolvedValue(36) };
    const service = new FfmpegVideoEncoderService(frameCapture as any);

    await encodeTracked(
      service,
      { ...output, durationMs: 3000, tracks: [] },
      { fps: 12, format: 'webp-animated', posterTimeMs: 1050 },
    );

    const posterCall = spawnCalls[spawnCalls.length - 1];
    expect(posterCall.args[posterCall.args.indexOf('-i') + 1]).toMatch(/frame-00014\.png$/);
  });

  it.each(['mp4', 'webm'] as const)('normalizes odd %s frame dimensions for 4:2:0 encoding', async (format) => {
    const frameCapture = { captureFrames: vi.fn().mockResolvedValue(30) };
    const service = new FfmpegVideoEncoderService(frameCapture as any);
    vi.spyOn(service as any, 'mixAudio').mockResolvedValue(null);

    await encodeTracked(
      service,
      { ...output, width: 1080, height: 1920 },
      { fps: 30, scale: 0.56, format },
    );

    const muxCall = spawnCalls.find((c) =>
      c.args.some((a) => a.includes('frame-%05d')),
    );
    const args = muxCall!.args;
    expect(args[args.indexOf('-vf') + 1]).toBe('scale=trunc(iw/2)*2:trunc(ih/2)*2');
  });

  const mixGraph = async (out: any): Promise<string> => {
    const service = new FfmpegVideoEncoderService();
    vi.spyOn(service as any, 'getAudioDurationMs').mockResolvedValue(60000);
    vi.spyOn(service as any, 'downloadAudio').mockResolvedValue('/tmp/fake.mp4');
    await service.mixAudio(out, '/tmp');
    const mixCall = spawnCalls.find((c) => c.args.includes('-filter_complex'));
    expect(mixCall).toBeTruthy();
    return mixCall!.args[mixCall!.args.indexOf('-filter_complex') + 1];
  };

  it('emits a per-frame volume expression when a clip has volume keyframes', async () => {
    const graph = await mixGraph({
      ...output,
      tracks: [
        {
          type: 'audio',
          gain: 0.5,
          clips: [
            {
              id: 'm1',
              startMs: 0,
              endMs: 4000,
              src: 'https://example.com/m.mp3',
              volume: 1,
              keyframes: [
                { tMs: 0, props: { volume: 0 } },
                { tMs: 4000, props: { volume: 1 } },
              ],
            },
          ],
        },
      ],
    });

    // The constant filter must be gone; the quoted expression carries track
    // gain baked in (endpoint 1 × 0.5) and evaluates per frame.
    expect(graph).toContain(":eval=frame");
    expect(graph).toMatch(/volume='[^']*':eval=frame/);
    expect(graph).not.toMatch(/volume=0\.5[,:]/);
    // Linear ramp 0 → 0.5 over 4s: slope 0.125, first segment min(t,0.1).
    expect(graph).toContain('+0.125*(min(t,0.1)-min(t,0))');
  });

  it('keeps the constant volume filter when no volume keyframes exist', async () => {
    const graph = await mixGraph({
      ...output,
      tracks: [
        {
          type: 'audio',
          gain: 0.5,
          clips: [
            {
              id: 'm1',
              startMs: 0,
              endMs: 4000,
              src: 'https://example.com/m.mp3',
              volume: 1,
              keyframes: [{ tMs: 0, props: { x: 10 } }],
            },
          ],
        },
      ],
    });
    expect(graph).toContain('volume=0.5000');
    expect(graph).not.toContain('eval=frame');
  });

  it('mixes a video clip whose base volume is 0 but whose keyframes raise it', async () => {
    const graph = await mixGraph({
      ...output,
      tracks: [
        {
          type: 'video',
          gain: 1,
          clips: [
            {
              id: 'v1',
              startMs: 0,
              endMs: 2000,
              src: 'https://example.com/v.mp4',
              volume: 0,
              keyframes: [
                { tMs: 0, props: { volume: 0 } },
                { tMs: 2000, props: { volume: 0.8 } },
              ],
            },
          ],
        },
      ],
    });
    expect(graph).toContain('[p0]');
    expect(graph).toContain(':eval=frame');
  });

  it('emits the constant filter for keyframes that sample flat', async () => {
    const graph = await mixGraph({
      ...output,
      tracks: [
        {
          type: 'audio',
          gain: 1,
          clips: [
            {
              id: 'm1',
              startMs: 0,
              endMs: 2000,
              src: 'https://example.com/m.mp3',
              keyframes: [
                { tMs: 0, props: { volume: 0.3 } },
                { tMs: 2000, props: { volume: 0.3 } },
              ],
            },
          ],
        },
      ],
    });
    expect(graph).toContain('volume=0.3000');
    expect(graph).not.toContain('eval=frame');
  });
});

describe('formatExtension', () => {
  it('maps webp-animated to webp (ffmpeg infers the muxer from the extension)', async () => {
    const { formatExtension } = await import('./ffmpeg-video-encoder.service');
    expect(formatExtension('webp-animated')).toBe('webp');
    expect(formatExtension('mp4')).toBe('mp4');
    expect(formatExtension('webm')).toBe('webm');
    expect(formatExtension('gif')).toBe('gif');
  });

  it('encode() writes output.webp for webp-animated (regression: output.webp-animated fails ffmpeg with Invalid argument)', async () => {
    const frameCapture = { captureFrames: vi.fn().mockResolvedValue(36) };
    const service = new FfmpegVideoEncoderService(frameCapture as any);
    vi.spyOn(service as any, 'mixAudio').mockResolvedValue(null);
    const out: any = {
      width: 540, height: 540, fps: 12, durationMs: 3000,
      tracks: [{ type: 'video', gain: 1, clips: [] }],
    };
    await encodeTracked(service, out, { fps: 12, format: 'webp-animated' });
    const muxCall = spawnCalls.find((c) =>
      c.args.some((a) => a.includes('frame-%05d')),
    );
    expect(muxCall).toBeTruthy();
    const outPath = muxCall!.args[muxCall!.args.length - 1];
    expect(outPath).toMatch(/output\.webp$/);
  });
});

describe('FfmpegVideoEncoderService.mixAudio loudness and hidden tracks', () => {
  beforeEach(() => {
    spawnCalls.length = 0;
  });

  const output: any = {
    width: 1080,
    height: 1080,
    fps: 30,
    durationMs: 12685,
    tracks: [
      {
        type: 'video',
        gain: 1,
        clips: [
          {
            id: 'clip-1',
            startMs: 0,
            endMs: 12685,
            src: 'https://example.com/uploads/clip.mp4',
          },
        ],
      },
    ],
  };

  const mixGraph = async (out: any, normalizeLoudness = false): Promise<string | null> => {
    const service = new FfmpegVideoEncoderService();
    vi.spyOn(service as any, 'getAudioDurationMs').mockResolvedValue(60000);
    vi.spyOn(service as any, 'downloadAudio').mockResolvedValue('/tmp/fake.mp4');
    const mixed = await service.mixAudio(out, '/tmp', normalizeLoudness);
    if (!mixed) return null;
    // Last matching call: a test may mix twice with different options.
    const mixCall = [...spawnCalls].reverse().find((c) => c.args.includes('-filter_complex'));
    expect(mixCall).toBeTruthy();
    return mixCall!.args[mixCall!.args.indexOf('-filter_complex') + 1];
  };

  it('appends loudnorm after the final mix only when normalizeLoudness is on', async () => {
    const withNorm = await mixGraph(output, true);
    expect(withNorm).toContain('loudnorm=I=-14:TP=-1.5');
    // It must sit on the FINAL mix chain (the [outa] leg), not on a stem.
    expect(withNorm).toContain('loudnorm=I=-14:TP=-1.5[outa]');

    const without = await mixGraph(output, false);
    expect(without).not.toContain('loudnorm');
  });

  it('encode() forwards the normalizeLoudness option to mixAudio', async () => {
    const frameCapture = { captureFrames: vi.fn().mockResolvedValue(10) };
    const service = new FfmpegVideoEncoderService(frameCapture as any);
    const mix = vi.spyOn(service as any, 'mixAudio').mockResolvedValue('/tmp/mixed-audio.wav');
    await encodeTracked(service, output, { fps: 30, format: 'mp4', normalizeLoudness: true });
    expect(mix).toHaveBeenCalledWith(output, expect.any(String), true, undefined);
  });

  it('does not download audio for a zero-volume video clip', async () => {
    const service = new FfmpegVideoEncoderService();
    const download = vi.spyOn(service as any, 'downloadAudio');
    const mixed = await service.mixAudio({
      ...output,
      tracks: [{
        type: 'video',
        clips: [{
          id: 'silent-video', startMs: 0, endMs: 1000,
          src: 'http://127.0.0.1:38663/motion.mp4', volume: 0,
        }],
      }],
    }, '/tmp');

    expect(mixed).toBeNull();
    expect(download).not.toHaveBeenCalled();
  });

  it('does not download or mix audio for a Freeze Frame hold (speed 0)', async () => {
    // The preview never creates a media element for a held clip, so the export
    // must keep the hold's duration silent too.
    const service = new FfmpegVideoEncoderService();
    const download = vi.spyOn(service as any, 'downloadAudio');
    const mixed = await service.mixAudio({
      ...output,
      tracks: [{
        type: 'video',
        clips: [{
          id: 'hold', startMs: 0, endMs: 2000,
          src: 'http://127.0.0.1:38663/motion.mp4', speed: 0, trimInMs: 500,
        }],
      }],
    }, '/tmp');

    expect(mixed).toBeNull();
    expect(download).not.toHaveBeenCalled();
  });

  it('a hidden track contributes nothing to the mix (like a muted one)', async () => {
    const hiddenOut = {
      ...output,
      tracks: [{ ...output.tracks[0], hidden: true }],
    };
    const service = new FfmpegVideoEncoderService();
    vi.spyOn(service as any, 'getAudioDurationMs').mockResolvedValue(60000);
    const download = vi.spyOn(service as any, 'downloadAudio').mockResolvedValue('/tmp/fake.mp4');
    const mixed = await service.mixAudio(hiddenOut, '/tmp');
    expect(mixed).toBeNull();
    // Not even downloaded — a hidden track is excluded everywhere.
    expect(download).not.toHaveBeenCalled();
  });

  it('returns null (no audio at all) when every clip source is silent', async () => {
    const service = new FfmpegVideoEncoderService();
    vi.spyOn(service as any, 'getAudioDurationMs').mockResolvedValue(60000);
    vi.spyOn(service as any, 'downloadAudio').mockResolvedValue('/tmp/fake.mp4');
    vi.spyOn(service as any, 'hasAudioStream').mockResolvedValue(false);
    const mixed = await service.mixAudio(output, '/tmp');
    expect(mixed).toBeNull();
  });

  it('skips a no-audio-stream source instead of aborting the whole mix', async () => {
    // Regression: a video clip with volume > 0 but no audio stream in its
    // source made ffmpeg abort with "Stream specifier ':a' ... matches no
    // streams", failing the render after all frames were already captured.
    const twoClips = {
      ...output,
      tracks: [
        {
          type: 'video',
          gain: 1,
          clips: [
            {
              id: 'silent',
              startMs: 0,
              endMs: 6000,
              src: 'https://example.com/uploads/silent.mp4',
            },
            {
              id: 'audible',
              startMs: 0,
              endMs: 8000,
              src: 'https://example.com/uploads/audible.mp4',
            },
          ],
        },
      ],
    };
    const service = new FfmpegVideoEncoderService();
    vi.spyOn(service as any, 'getAudioDurationMs').mockResolvedValue(60000);
    const download = vi
      .spyOn(service as any, 'downloadAudio')
      .mockResolvedValueOnce('/tmp/silent.mp4')
      .mockResolvedValueOnce('/tmp/audible.mp4');
    vi.spyOn(service as any, 'hasAudioStream').mockImplementation(
      async (p: string) => p.includes('audible'),
    );

    const mixed = await service.mixAudio(twoClips, '/tmp');
    expect(mixed).toBeTruthy();
    expect(download).toHaveBeenCalledTimes(2);

    const mixCall = [...spawnCalls].reverse().find((c) => c.args.includes('-filter_complex'));
    expect(mixCall).toBeTruthy();
    // Only the audible file is an input, so it is stream [0:a] in the graph.
    const graph = mixCall!.args[mixCall!.args.indexOf('-filter_complex') + 1];
    expect(graph).toContain('[0:a]');
    const fileInputs = mixCall!.args.filter((a, i) => a === '-i' && mixCall!.args[i + 1]?.includes('.mp4'));
    expect(fileInputs).toHaveLength(1);
    expect(mixCall!.args).toContain('/tmp/audible.mp4');
    expect(mixCall!.args).not.toContain('/tmp/silent.mp4');
  });
});

describe('FfmpegVideoEncoderService.downloadAudio byte cap', () => {
  const CHUNK_SIZE = 16 * 1024 * 1024;

  function lazyStream(totalBytes: number, chunkSize = CHUNK_SIZE) {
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

  function response(
    stream: ReturnType<typeof lazyStream>,
    headers: Record<string, string> = {},
  ) {
    const arrayBuffer = vi.fn(async () => {
      throw new Error('arrayBuffer must not be used for capped downloads');
    });
    return {
      ok: true,
      status: 200,
      headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
      body: stream.body,
      arrayBuffer,
    };
  }

  beforeEach(() => {
    mockSafeFetch.mockReset();
    mockWriteFileSync.mockReset();
  });

  it('streams a source under the cap to disk', async () => {
    const stream = lazyStream(1024);
    mockSafeFetch.mockResolvedValue(
      response(stream, { 'content-type': 'audio/mpeg' }),
    );

    const service = new FfmpegVideoEncoderService();
    const filePath = await (service as any).downloadAudio(
      'https://cdn.example.com/voice.mp3',
      '/tmp',
      0,
    );

    expect(filePath).toBe('/tmp/audio-0.mp3');
    expect(mockWriteFileSync).toHaveBeenCalledWith(filePath, expect.any(Buffer));
    expect(stream.bytesRead()).toBe(1024);
  });

  it('stops streaming at the 500 MB cap when content-length lies', async () => {
    const stream = lazyStream(MAX_AUDIO_SOURCE_BYTES * 2);
    const res = response(stream, {
      'content-type': 'audio/mpeg',
      'content-length': '1024',
    });
    mockSafeFetch.mockResolvedValue(res);

    const service = new FfmpegVideoEncoderService();
    await expect(
      (service as any).downloadAudio('https://cdn.example.com/huge.mp3', '/tmp', 0),
    ).rejects.toThrow(/Audio download exceeds the 500 MB limit/);

    expect(res.arrayBuffer).not.toHaveBeenCalled();
    expect(stream.bytesRead()).toBeLessThanOrEqual(
      MAX_AUDIO_SOURCE_BYTES + CHUNK_SIZE,
    );
    expect(stream.bytesRead()).toBeLessThan(MAX_AUDIO_SOURCE_BYTES * 2);
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it('rejects a declared content-length over the cap without reading the body', async () => {
    const stream = lazyStream(1024);
    const res = response(stream, {
      'content-type': 'audio/mpeg',
      'content-length': String(MAX_AUDIO_SOURCE_BYTES + 1),
    });
    mockSafeFetch.mockResolvedValue(res);

    const service = new FfmpegVideoEncoderService();
    await expect(
      (service as any).downloadAudio('https://cdn.example.com/huge.mp3', '/tmp', 0),
    ).rejects.toThrow(/Audio download exceeds the 500 MB limit/);

    expect(stream.bytesRead()).toBe(0);
    expect(res.arrayBuffer).not.toHaveBeenCalled();
  });
});

describe('render deadline cancellation', () => {
  beforeEach(() => {
    spawnCalls.length = 0;
    spawnProcs.length = 0;
    holdSpawn = false;
  });

  it('runFfmpeg SIGKILLs the child and rejects with the deadline reason', async () => {
    holdSpawn = true;
    try {
      const controller = new AbortController();
      const deadline = new Error('deadline exceeded');
      const running = runFfmpeg(['-i', 'in.mp4', 'out.mp4'], controller.signal);
      controller.abort(deadline);
      await expect(running).rejects.toBe(deadline);
      expect(spawnProcs[0].kill).toHaveBeenCalledWith('SIGKILL');
    } finally {
      holdSpawn = false;
    }
  });

  it('runFfmpeg rejects immediately when the signal already aborted (no child spawned)', async () => {
    const controller = new AbortController();
    const deadline = new Error('already over');
    controller.abort(deadline);
    await expect(runFfmpeg(['-i', 'x'], controller.signal)).rejects.toBe(deadline);
    expect(spawnCalls).toHaveLength(0);
  });

  it('encode() forwards the deadline signal to frame capture', async () => {
    const frameCapture = { captureFrames: vi.fn().mockResolvedValue(30) };
    const service = new FfmpegVideoEncoderService(frameCapture as any);
    vi.spyOn(service as any, 'mixAudio').mockResolvedValue(null);
    const controller = new AbortController();
    const out: any = {
      width: 540, height: 540, fps: 30, durationMs: 1000, tracks: [],
    };

    const result = await service.encode(out, { fps: 30, format: 'mp4', signal: controller.signal });
    service.cleanup(path.dirname(result.videoPath));

    expect(frameCapture.captureFrames).toHaveBeenCalledWith(
      out,
      30,
      expect.any(String),
      expect.any(Function),
      undefined,
      1,
      controller.signal,
    );
  });

  it('encode() removes its private work dir when a deadline aborts capture', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'encoder-abort-'));
    const controller = new AbortController();
    const deadline = new Error('render deadline');
    const frameCapture = {
      captureFrames: vi.fn(async () => {
        // Simulate an in-flight capture that is torn down by the deadline.
        controller.abort(deadline);
        throw deadline;
      }),
    };
    const service = new FfmpegVideoEncoderService(frameCapture as any);
    const out: any = {
      width: 540, height: 540, fps: 30, durationMs: 1000, tracks: [],
    };

    await expect(
      service.encode(out, { fps: 30, format: 'mp4', tmpDir, signal: controller.signal }),
    ).rejects.toBe(deadline);
    // No caller remains to consume the partial frames/output: the encoder must
    // remove the whole directory itself.
    expect(fs.existsSync(tmpDir)).toBe(false);
  });

  it('encode() keeps a caller-owned work dir on success for artifact consumption', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'encoder-keep-'));
    const frameCapture = { captureFrames: vi.fn().mockResolvedValue(30) };
    const service = new FfmpegVideoEncoderService(frameCapture as any);
    vi.spyOn(service as any, 'mixAudio').mockResolvedValue(null);
    const out: any = {
      width: 540, height: 540, fps: 30, durationMs: 1000, tracks: [],
    };

    try {
      const result = await service.encode(out, { fps: 30, format: 'mp4', tmpDir });
      expect(result.videoPath.startsWith(tmpDir)).toBe(true);
      expect(fs.existsSync(tmpDir)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('FfmpegVideoEncoderService.downloadAudio failure redaction', () => {
  beforeEach(() => {
    mockSafeFetch.mockReset();
    mockWriteFileSync.mockReset();
  });

  it('keeps status and host context but drops signed URL secrets', async () => {
    mockSafeFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      headers: { get: () => null },
    } as any);

    const service = new FfmpegVideoEncoderService();
    const error = await (service as any)
      .downloadAudio(
        'https://user:pass@cdn.example.com/audio.mp3?X-Amz-Signature=secret&X-Amz-Credential=key#frag',
        '/tmp',
        2,
      )
      .catch((err: Error) => err);

    expect(error.message).toBe(
      'Audio download failed (403) for audio-2 from https://cdn.example.com',
    );
    expect(error.message).not.toContain('secret');
    expect(error.message).not.toContain('X-Amz-Credential');
    expect(error.message).not.toContain('user:pass');
    expect(error.message).not.toContain('/audio.mp3');
  });
});
