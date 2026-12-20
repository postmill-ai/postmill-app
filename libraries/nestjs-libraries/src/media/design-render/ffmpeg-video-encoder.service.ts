import { Injectable, Logger } from '@nestjs/common';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { redactUrlForTelemetry } from '@postmill-ai/helpers/utils/url-redaction';
import { ChromiumFrameCaptureService } from './chromium-frame-capture.service';
import type { FrameCaptureProgress } from './chromium-frame-capture.service';
import { hasVolumeKeyframes } from '../designer-doc/keyframes';
import {
  averageSpeedForClip,
  hasSpeedCurve,
  sourceTimeForClipTime,
} from '../designer-doc/speed-curve';
import {
  sampleVolumeEnvelope,
  volumeEnvelopeExpr,
} from './volume-envelope';
import { renderAbortError, throwIfAborted } from './render-deadline';
import type { VideoClip, VideoOutput, VideoTrack } from './design-render.types';

// 1.7: hard ceiling for a single downloaded audio source (an audio clip, or
// the audio track of a video clip). Mirrors the Designer render-asset and
// merge caps; audio was previously unbounded.
export const MAX_AUDIO_SOURCE_BYTES = 500 * 1024 * 1024;

function getFfmpegPath(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const staticPath = require('ffmpeg-static') as string | undefined;
    if (staticPath && fs.existsSync(staticPath)) return staticPath;
  } catch {}
  return 'ffmpeg';
}

export function ffmpegErrorDetail(stderr: string): string {
  const rootCause = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) =>
      /width not divisible|height not divisible|No such filter|Error parsing options|Error initializing output stream|Error while opening encoder|Invalid (?:argument|data)/i.test(line)
    );
  return (rootCause || stderr.trim().slice(-800)).slice(0, 800);
}

/**
 * Run ffmpeg to completion. When `signal` aborts (render deadline), the child
 * is SIGKILLed — SIGTERM is ignored by ffmpeg while it is writing — and the
 * promise rejects with the deadline reason, so the encoder unwinds promptly
 * instead of leaving an orphaned encoder burning CPU.
 */
export function runFfmpeg(args: string[], signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(renderAbortError(signal));
  return new Promise((resolve, reject) => {
    const binary = getFfmpegPath();
    const proc = spawn(binary, args, { stdio: 'pipe' });
    let stderr = '';
    let settled = false;
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onAbort = () => {
      proc.kill('SIGKILL');
      finish(() => reject(renderAbortError(signal)));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    proc.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    proc.on('error', (err) => finish(() => reject(err)));
    proc.on('close', (code) => {
      if (settled) return;
      if (code === 0) return finish(resolve);
      finish(() => reject(new Error(`ffmpeg exited ${code}: ${ffmpegErrorDetail(stderr)}`)));
    });
  });
}

/**
 * Run a short ffmpeg probe (`-i file`) and resolve with its stderr. Abortable
 * on the same deadline as the render: a wedged probe must not outlive it.
 */
function probeFfmpeg(args: string[], signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(renderAbortError(signal));
  return new Promise((resolve, reject) => {
    const binary = getFfmpegPath();
    const proc = spawn(binary, args, { stdio: 'pipe' });
    let stderr = '';
    let settled = false;
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onAbort = () => {
      proc.kill('SIGKILL');
      finish(() => reject(renderAbortError(signal)));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    proc.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    proc.on('error', (err) => finish(() => reject(err)));
    proc.on('close', () => finish(() => resolve(stderr)));
  });
}

function resolveMediaUrl(src?: string): string | undefined {
  if (!src) return undefined;
  if (/^(data:|https?:|blob:|file:)/i.test(src)) return src;
  const baseUrl =
    process.env.NEXT_PUBLIC_BACKEND_URL ||
    process.env.FRONTEND_URL ||
    'http://localhost:3000';
  const prefix = baseUrl.replace(/\/$/, '');
  if (src.startsWith('/')) return prefix + src;
  return prefix + '/' + src;
}

function getClipDuration(clip: VideoClip): number {
  return clip.endMs - clip.startMs;
}

function getEffectiveEnd(clip: VideoClip): number {
  return clip.endMs + (clip.freezeAtMs || 0);
}

const ATEMPO_MIN = 0.5;
const ATEMPO_MAX = 2;
/**
 * Hard cap on the number of filters in one atempo chain. The supported tempo
 * range (0.1–10) needs at most four, so this only trips for invalid input that
 * slipped past composition validation — where an unbounded loop would otherwise
 * grow the filter array until the process runs out of memory.
 */
const MAX_ATEMPO_FILTERS = 8;

/**
 * Convert one playback tempo into a bounded atempo filter chain (atempo only
 * accepts 0.5–2 per instance). Reject non-finite/non-positive tempos instead of
 * looping forever: a negative or Infinite `remaining` never reaches the range.
 * Exported for unit testing.
 */
export function atempoChain(tempo: number): number[] {
  if (!Number.isFinite(tempo) || tempo <= 0) {
    throw new Error(`Invalid audio tempo ${String(tempo)}`);
  }
  if (tempo >= ATEMPO_MIN && tempo <= ATEMPO_MAX) return [tempo];

  const chain: number[] = [];
  let remaining = tempo;
  while (remaining > ATEMPO_MAX) {
    if (chain.length >= MAX_ATEMPO_FILTERS) {
      throw new Error(`Audio tempo ${tempo} needs too many atempo filters`);
    }
    chain.push(ATEMPO_MAX);
    remaining /= ATEMPO_MAX;
  }
  while (remaining < ATEMPO_MIN) {
    if (chain.length >= MAX_ATEMPO_FILTERS) {
      throw new Error(`Audio tempo ${tempo} needs too many atempo filters`);
    }
    chain.push(ATEMPO_MIN);
    remaining /= ATEMPO_MIN;
  }
  chain.push(remaining);
  return chain;
}

/**
 * File extension for a render format. ffmpeg infers the muxer from the output
 * extension, so the internal format id 'webp-animated' must become '.webp' —
 * 'output.webp-animated' fails with "Invalid argument".
 */
export function formatExtension(format: string): string {
  return format === 'webp-animated' ? 'webp' : format;
}

export function posterSeekSeconds(durationMs: number, posterTimeMs?: number): number {
  if (posterTimeMs === undefined) return Math.max(0, durationMs / 2000);
  const lastFrameMs = Math.max(0, durationMs - 1);
  return Math.max(0, Math.min(posterTimeMs, lastFrameMs)) / 1000;
}

export function posterCaptureFrameNumber(
  durationMs: number,
  fps: number,
  posterTimeMs?: number,
): number {
  const totalFrames = Math.max(1, Math.ceil((durationMs / 1000) * fps));
  if (posterTimeMs === undefined) return Math.max(1, Math.floor(totalFrames / 2));
  const nearestIndex = Math.round((posterTimeMs / 1000) * fps);
  return Math.min(totalFrames, Math.max(1, nearestIndex + 1));
}

export interface VideoEncodeOptions {
  fps?: number;
  /** Resolution multiplier over the composition canvas (default 1). */
  scale?: number;
  bitrateKbps?: number;
  format?: 'mp4' | 'webm' | 'gif' | 'webp-animated';
  quality?: number;
  jobId?: string;
  orgId?: string;
  renderToken?: string;
  /**
   * Local dir of the job's pre-downloaded render assets, served to the capture
   * pages by request interception. Defaults to `renderWorkDir(jobId)/assets`;
   * the Podman worker passes the mounted `/work/assets`. Never serialized.
   */
  assetsDir?: string;
  /**
   * Frame-capture progress hook (global completed count). In-process renders wire
   * this to the Redis progress channel; the container worker wires it to the
   * render-progress HTTP route. Never serialized into a job spec.
   */
  onProgress?: (progress: FrameCaptureProgress) => void;
  /**
   * Apply EBU R128 loudness normalization (`loudnorm=I=-14:TP=-1.5`,
   * single-pass) to the final audio mix — the -14 LUFS / -1.5 dBTP target the
   * social platforms normalize to. No-op when the composition has no audio.
   */
  normalizeLoudness?: boolean;
  /** Timeline timestamp for poster extraction; absent retains midpoint behavior. */
  posterTimeMs?: number;
  /**
   * Caller-owned work directory for frames/audio/output. The orchestrator
   * passes a directory inside the job's shared workdir so its own `finally`
   * can always remove the artifacts — even if this encode settles after the
   * deadline. When absent the encoder creates (and removes on failure) its own
   * `postmill-render-*` mkdtemp directory.
   */
  tmpDir?: string;
  /**
   * Render deadline signal. On abort the capture browser is closed, ffmpeg
   * children are SIGKILLed, and this encoder removes its work dir before
   * rejecting — no detached compute or leaked temp output.
   */
  signal?: AbortSignal;
}

export interface EncodeResult {
  videoPath: string;
  thumbnailPath: string;
}

interface AudioInput {
  index: number;
  clip: VideoClip;
  track: VideoTrack;
  filePath: string;
  sourceDurationMs: number;
}

@Injectable()
export class FfmpegVideoEncoderService {
  private readonly _logger = new Logger(FfmpegVideoEncoderService.name);

  constructor(
    private _frameCapture: ChromiumFrameCaptureService,
  ) {}

  async encode(
    output: VideoOutput,
    options: VideoEncodeOptions,
  ): Promise<EncodeResult> {
    const tmpDir =
      options.tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'postmill-render-'));
    if (options.tmpDir) fs.mkdirSync(tmpDir, { recursive: true });
    const signal = options.signal;
    const fps = options.fps || output.fps || 30;
    const scale = options.scale && options.scale > 0 ? options.scale : 1;
    // Frames are captured at canvas×scale, so the encoded raster is scaled too.
    const outWidth = Math.round(output.width * scale);
    const outHeight = Math.round(output.height * scale);
    const bitrateKbps = options.bitrateKbps || 8000;
    const format = options.format || 'mp4';
    let succeeded = false;

    try {
      throwIfAborted(signal);
      // 1. Capture frame sequence.
      const routeOptions =
        options.jobId && options.orgId && options.renderToken
          ? {
              jobId: options.jobId,
              orgId: options.orgId,
              token: options.renderToken,
              assetsDir: options.assetsDir,
            }
          : undefined;
      await this._frameCapture.captureFrames(output, fps, tmpDir, (p) => {
        this._logger.debug(`Frame ${p.frame}/${p.total}`);
        options.onProgress?.(p);
      }, routeOptions, scale, signal);
      throwIfAborted(signal);

      const durationS = output.durationMs / 1000;
      const videoPath = path.join(tmpDir, `output.${formatExtension(format)}`);
      const framePattern = path.join(tmpDir, 'frame-%05d.png');

      if (format === 'gif' || format === 'webp-animated') {
        // Animated image: no audio.
        if (format === 'gif') {
          // Animated GIF: small palette, lanczos scaling.
          await runFfmpeg([
            '-y',
            '-framerate',
            String(fps),
            '-i',
            framePattern,
            '-vf',
            `fps=${fps},scale=${outWidth}:${outHeight}:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer`,
            '-loop',
            '0',
            videoPath,
          ], signal);
        } else {
          // Animated WebP via libwebp.
          const webpQuality = Math.round((options.quality ?? 0.8) * 100);
          await runFfmpeg([
            '-y',
            '-framerate',
            String(fps),
            '-i',
            framePattern,
            '-vf',
            `fps=${fps},scale=${outWidth}:${outHeight}:flags=lanczos`,
            '-c:v',
            'libwebp',
            '-loop',
            '0',
            '-preset',
            'default',
            '-q:v',
            String(webpQuality),
            videoPath,
          ], signal);
        }
      } else {
        // 2. Mix audio if present. When the composition has no audible clips
        // there is nothing to mix — but the export still gets a SILENT stereo
        // track (anullsrc) rather than `-an`: players and social platforms
        // treat video-only files inconsistently (no duration, no mute toggle,
        // occasional upload rejection), and editors like CapCut export silence
        // the same way.
        const audioPath = await this.mixAudio(output, tmpDir, options.normalizeLoudness === true, signal);
        const audioInput = audioPath
          ? ['-i', audioPath]
          : ['-f', 'lavfi', '-i', 'anullsrc=cl=stereo:r=44100'];

        // 3. Encode final video.
        const isWebm = format === 'webm';
        const args = [
          '-y',
          '-framerate',
          String(fps),
          '-i',
          framePattern,
          // The audio input must follow the frame input directly: placing it
          // after output options (-c:v/-pix_fmt/-t) makes ffmpeg parse those
          // as INPUT options for the wav and abort with "Error parsing
          // options for input file".
          ...audioInput,
          '-vf',
          'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-c:v',
          isWebm ? 'libvpx-vp9' : 'libx264',
          ...(isWebm
            ? ['-pix_fmt', 'yuva420p', '-b:v', `${bitrateKbps}k`]
            : [
                '-pix_fmt',
                'yuv420p',
                '-preset',
                'medium',
                '-b:v',
                `${bitrateKbps}k`,
                '-maxrate',
                `${Math.round(bitrateKbps * 1.5)}k`,
                '-bufsize',
                `${bitrateKbps * 2}k`,
              ]),
          '-t',
          String(durationS),
        ];

        args.push(
          '-c:a',
          isWebm ? 'libopus' : 'aac',
          '-b:a',
          '128k',
          '-shortest',
        );

        args.push(videoPath);
        await runFfmpeg(args, signal);
      }

      // 4. Extract the selected poster, or retain the legacy midpoint when absent.
      const thumbnailPath = path.join(tmpDir, 'thumbnail.jpg');
      if (format === 'webp-animated') {
        // Distro ffmpeg's webp decoder can't read ANIM/ANMF chunks, so convert
        // the nearest captured frame instead of decoding the animated container.
        const frameNumber = posterCaptureFrameNumber(output.durationMs, fps, options.posterTimeMs);
        const posterFrame = path.join(
          tmpDir,
          `frame-${String(frameNumber).padStart(5, '0')}.png`,
        );
        await runFfmpeg(['-y', '-i', posterFrame, '-frames:v', '1', '-q:v', '2', thumbnailPath], signal);
      } else {
        await runFfmpeg([
          '-y',
          '-ss',
          String(posterSeekSeconds(output.durationMs, options.posterTimeMs)),
          '-i',
          videoPath,
          '-frames:v',
          '1',
          '-q:v',
          '2',
          thumbnailPath,
        ], signal);
      }

      throwIfAborted(signal);
      succeeded = true;
      return { videoPath, thumbnailPath };
    } catch (err) {
      const detail = err instanceof Error && err.message.startsWith('ffmpeg exited')
        ? ffmpegErrorDetail(err.message)
        : err instanceof Error
          ? err.name
          : 'unknown error';
      this._logger.warn(
        `Video encode failed (${outWidth}x${outHeight}, scale=${scale}, fps=${fps}, format=${format}, bitrate=${bitrateKbps}k): ${detail}`
      );
      throw err;
    } finally {
      // On abort/failure the encoder's private directory must not outlive the
      // render: no caller is left to consume or delete the partial artifacts.
      // On success the caller reads the returned paths and removes the dir.
      if (!succeeded) this.cleanup(tmpDir);
    }
  }

  /**
   * Mix all audio clips into a single WAV file aligned to the timeline.
   * Returns the mixed audio path, or null if there are no audible clips.
   */
  async mixAudio(
    output: VideoOutput,
    tmpDir: string,
    normalizeLoudness = false,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const audioInputs: AudioInput[] = [];
    const downloadCache = new Map<string, string>();

    for (const track of output.tracks) {
      throwIfAborted(signal);
      // A muted track contributes nothing to the mix (the preview engine skips
      // it the same way) — and it must not feed the ducking sidechain either.
      // A hidden track is excluded from every renderer, so its audio goes too.
      if (track.muted || track.hidden) continue;
      const trackGain = track.gain ?? 1;
      for (const clip of track.clips) {
        throwIfAborted(signal);
        const effectiveEnd = getEffectiveEnd(clip);
        const timelineDuration = effectiveEnd - clip.startMs;
        if (timelineDuration <= 0) continue;
        if (!clip.src) continue;
        // A Freeze Frame hold (speed 0) contributes no audio: the preview never
        // creates a media element for it, so exporting its source audio for the
        // hold's duration would break preview/export parity. The timeline keeps
        // the hold's duration as silence.
        if (clip.speed === 0) continue;

        const isAudioTrack = track.type === 'audio';
        // A base volume of 0 no longer silences the clip when volume keyframes
        // raise it above zero somewhere along the clip.
        const keyframedAudible =
          hasVolumeKeyframes(clip) &&
          (clip.keyframes || []).some((kf) => (kf.props.volume ?? 0) > 0);
        const isVideoWithAudio =
          track.type === 'video' && ((clip.volume ?? 1) > 0 || keyframedAudible);
        if (!isAudioTrack && !isVideoWithAudio) continue;

        const url = resolveMediaUrl(clip.src);
        if (!url) continue;

        let filePath = downloadCache.get(url);
        if (!filePath) {
          filePath = await this.downloadAudio(url, tmpDir, audioInputs.length, signal);
          downloadCache.set(url, filePath);
        }

        // A video clip can be "audible" by config (volume > 0) while its
        // source file carries no audio stream at all — referencing `[i:a]`
        // for such an input aborts the whole mix with "Stream specifier ':a'
        // ... matches no streams". Silence contributes nothing, so skip it.
        if (!(await this.hasAudioStream(filePath, signal))) {
          this._logger.warn(
            `Clip ${clip.id} has no audio stream in its source; skipping it in the mix`,
          );
          continue;
        }

        const sourceDurationMs = await this.getAudioDurationMs(filePath, signal);
        audioInputs.push({
          index: audioInputs.length,
          clip,
          track,
          filePath,
          sourceDurationMs,
        });
      }
    }

    if (audioInputs.length === 0) return null;

    const inputs: string[] = [];
    const filters: string[] = [];

    for (const input of audioInputs) {
      const { clip, track, filePath, sourceDurationMs, index } = input;
      const timelineDuration = getEffectiveEnd(clip) - clip.startMs;
      const clipVolume = clip.volume ?? 1;
      const trackGain = track.gain ?? 1;
      const volume = clipVolume * trackGain;
      const fadeInS = (clip.fadeInMs || 0) / 1000;
      const fadeOutS = (clip.fadeOutMs || 0) / 1000;
      const delayMs = clip.startMs;

      // Source trim: respect trimInMs and the portion consumed by speed/reverse.
      let sourceTrimLengthMs = timelineDuration;
      if (clip.speed) sourceTrimLengthMs = timelineDuration * clip.speed;
      // A speed ramp collapses to the clip's AVERAGE speed for audio: this
      // chain (atrim + atempo) is constant-rate, so the source window becomes
      // the curve's INTEGRATED consumption (what the per-frame video mapping
      // actually reads) and the tempo its average. Variable-tempo audio is a
      // separate project; the picture still ramps per frame.
      let tempo = clip.speed;
      if (hasSpeedCurve(clip) && clip.speed !== 0) {
        sourceTrimLengthMs =
          sourceTimeForClipTime(clip, timelineDuration) - (clip.trimInMs || 0);
        tempo = averageSpeedForClip(clip);
        this._logger.warn(
          `Clip ${clip.id} has a speedCurve: mixing its audio at the average speed (${tempo.toFixed(3)}x), not a variable tempo`,
        );
      }
      const trimInMs = clip.trimInMs || 0;
      const trimOutMs = Math.min(
        trimInMs + sourceTrimLengthMs,
        sourceDurationMs,
      );

      const filterParts: string[] = [];
      filterParts.push(
        `[${index}:a]atrim=start=${trimInMs / 1000}:end=${trimOutMs / 1000},asetpts=PTS-STARTPTS`,
      );

      if (clip.reverse) filterParts.push('areverse');
      if (tempo && tempo !== 1) {
        // atempo range is 0.5-2.0; chain if needed. Invalid tempos throw
        // rather than looping forever (see atempoChain).
        filterParts.push(...atempoChain(tempo).map((v) => `atempo=${v}`));
      }

      // Volume: constant when the clip carries no volume keyframes, otherwise
      // a piecewise-linear expression sampled from the SHARED interpolation at
      // 100ms steps — the same function the preview evaluates per tick, so a
      // bezier easing quantises identically on both sides. Track gain is baked
      // into the envelope values (the preview multiplies it per tick). The
      // expression sits after atrim/asetpts (and any atempo), so its `t` is
      // seconds from the clip's LOCAL start — the keyframe timeline. Fades
      // stay separate afade filters below and multiply downstream, mirroring
      // the preview's composition order.
      const envelope = hasVolumeKeyframes(clip)
        ? sampleVolumeEnvelope(clip, trackGain, timelineDuration)
        : null;
      const envelopeExpr = envelope ? volumeEnvelopeExpr(envelope) : null;
      if (envelopeExpr) {
        // Single quotes: the expression contains commas, which the filtergraph
        // parser would otherwise read as filter separators.
        filterParts.push(`volume='${envelopeExpr}':eval=frame`);
      } else if (envelope) {
        // Keyframed but sampled flat — the constant filter is the same
        // automation (and covers the expression's null case by construction).
        const flat = envelope[0].v;
        if (flat !== 1) filterParts.push(`volume=${flat.toFixed(4)}`);
      } else if (volume !== 1) {
        filterParts.push(`volume=${volume.toFixed(4)}`);
      }
      if (fadeInS > 0) {
        filterParts.push(`afade=t=in:st=0:d=${fadeInS.toFixed(3)}`);
      }
      if (fadeOutS > 0) {
        const start = Math.max(0, timelineDuration / 1000 - fadeOutS);
        filterParts.push(`afade=t=out:st=${start.toFixed(3)}:d=${fadeOutS.toFixed(3)}`);
      }

      filterParts.push(`adelay=delays=${delayMs}|${delayMs}:all=1`);
      // The output pad label terminates the chain: appended WITHOUT a comma —
      // `filter,[label]` parses as an empty filter and ffmpeg aborts with
      // "No such filter: ''".
      filters.push(`${filterParts.join(',')}[p${index}]`);

      inputs.push('-i', filePath);
    }

    const voiceInputs = audioInputs.filter((i) => !i.track.autoDuck);
    const duckingInputs = audioInputs.filter((i) => !!i.track.autoDuck);
    const finalLabels: string[] = [];

    if (duckingInputs.length > 0 && voiceInputs.length > 0) {
      // Build a sidechain signal from all non-ducked (voice) audio.
      const voiceLabels = voiceInputs.map((i) => `[p${i.index}]`).join('');
      filters.push(
        `${voiceLabels}amix=inputs=${voiceInputs.length}:duration=longest:dropout_transition=0[voiceMix]`,
      );
      // Duck each music input under the voice signal.
      for (const input of duckingInputs) {
        filters.push(
          `[p${input.index}][voiceMix]sidechaincompress=threshold=-26dB:ratio=4:attack=20:release=250:knee=2[dM${input.index}]`,
        );
        finalLabels.push(`[dM${input.index}]`);
      }
    }

    // Voice inputs go into the final mix (either individually or as the mixed voice stream).
    if (voiceInputs.length > 0 && duckingInputs.length > 0) {
      finalLabels.push('[voiceMix]');
    } else {
      for (const input of voiceInputs) {
        finalLabels.push(`[p${input.index}]`);
      }
    }

    // If nothing was ducking, include any ducking inputs raw.
    if (duckingInputs.length > 0 && voiceInputs.length === 0) {
      for (const input of duckingInputs) {
        finalLabels.push(`[p${input.index}]`);
      }
    }

    const finalMix = finalLabels.join('');
    // Loudness normalization sits AFTER the final mix so it measures (and
    // gains) the summed signal, not one stem — single-pass loudnorm at the
    // social-platform target (-14 LUFS integrated, -1.5 dBTP).
    const loudnorm = normalizeLoudness ? ',loudnorm=I=-14:TP=-1.5' : '';
    filters.push(
      `${finalMix}amix=inputs=${finalLabels.length}:duration=longest:dropout_transition=0${loudnorm}[outa]`,
    );

    const mixedPath = path.join(tmpDir, 'mixed-audio.wav');
    await runFfmpeg([
      '-y',
      ...inputs,
      '-filter_complex',
      filters.join(';'),
      '-map',
      '[outa]',
      '-ac',
      '2',
      '-ar',
      '48000',
      mixedPath,
    ], signal);

    return mixedPath;
  }

  private async downloadAudio(
    url: string,
    tmpDir: string,
    index: number,
    signal?: AbortSignal,
  ): Promise<string> {
    const res = await safeFetch(url, { signal });
    const safeUrl = redactUrlForTelemetry(url);
    if (!res.ok) {
      throw new Error(
        `Audio download failed (${res.status}) for audio-${index} from ${safeUrl}`,
      );
    }
    // Content-Length is advisory (absent on chunked responses, spoofable), so
    // it is only an early-out. Stream the body with a hard byte cap and abort
    // as soon as it is crossed instead of buffering an unbounded body.
    const tooLargeReason = `Audio download exceeds the 500 MB limit for audio-${index} from ${safeUrl}`;
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > MAX_AUDIO_SOURCE_BYTES) {
      throw new Error(tooLargeReason);
    }
    const buffer = await readResponseCapped(
      res,
      MAX_AUDIO_SOURCE_BYTES,
      tooLargeReason,
    );
    const ext = this.guessAudioExt(url, res.headers.get('content-type') || '');
    const filePath = path.join(tmpDir, `audio-${index}.${ext}`);
    fs.writeFileSync(filePath, buffer);
    return filePath;
  }

  private guessAudioExt(url: string, contentType: string): string {
    if (contentType.includes('mp4') || contentType.includes('mpeg4')) return 'mp4';
    if (contentType.includes('webm')) return 'webm';
    if (contentType.includes('wav')) return 'wav';
    if (contentType.includes('mp3') || contentType.includes('mpeg')) return 'mp3';
    if (contentType.includes('ogg')) return 'ogg';
    if (contentType.includes('m4a')) return 'm4a';
    const match = url.match(/\.([a-z0-9]{1,16})(?:\?[^\r\n]*)?$/i);
    return match?.[1] || 'bin';
  }

  /**
   * Probe a downloaded source for an audio stream. ffmpeg -i prints the
   * stream table on stderr: a "Stream #... Audio" line means audible input.
   * When ffmpeg ran but listed streams with no audio, the source is genuinely
   * silent (resolve false). Anything unparseable (unreadable file, mocked
   * probe in tests) keeps the previous behavior and lets the mix surface the
   * real error (resolve true).
   */
  private async hasAudioStream(filePath: string, signal?: AbortSignal): Promise<boolean> {
    const stderr = await probeFfmpeg(['-i', filePath], signal);
    if (/Stream #.*Audio/.test(stderr)) return true;
    return !/Stream #/.test(stderr);
  }

  private async getAudioDurationMs(filePath: string, signal?: AbortSignal): Promise<number> {
    try {
      const mm = await import('music-metadata');
      const meta = await mm.parseFile(filePath);
      const duration = meta.format.duration;
      if (duration) return duration * 1000;
    } catch {}
    // Fallback: probe with ffmpeg.
    const stderr = await probeFfmpeg(['-i', filePath], signal);
    const m = stderr.match(/Duration:\s(\d+):(\d+):(\d+\.\d+)/);
    if (!m) return 0;
    const hours = parseInt(m[1], 10);
    const minutes = parseInt(m[2], 10);
    const seconds = parseFloat(m[3]);
    return (hours * 3600 + minutes * 60 + seconds) * 1000;
  }

  cleanup(tmpDir: string): void {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}
