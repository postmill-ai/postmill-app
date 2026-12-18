import { execFile } from 'child_process';
import type { ChildProcess } from 'child_process';
import { promisify } from 'util';
import { writeFile, unlink, mkdtemp, rm, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { throwIfAborted } from '@postmill-ai/nestjs-libraries/media/design-render/render-deadline';
import type { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';

const execFileAsync = promisify(execFile);

/**
 * Node's promisified `execFile` resolves with `{ stdout, stderr }`; the unit-test
 * double replaces `execFile` with a bare callback function, for which `promisify`
 * resolves with stdout directly. Normalize both shapes.
 */
function execFileStdout(result: unknown): string {
  if (typeof result === 'string') return result;
  const stdout = (result as { stdout?: unknown } | null)?.stdout;
  if (typeof stdout === 'string') return stdout;
  if (Buffer.isBuffer(stdout)) return stdout.toString();
  return '';
}

/**
 * Run a child under the render deadline, SIGKILLing it when the signal fires.
 *
 * `execFile`'s `signal` option forwards to `spawn`, which sends SIGTERM and
 * rejects as soon as the signal fires — it does not wait for the child to
 * exit. A wedged ffmpeg/ffprobe ignores SIGTERM and would outlive the failed
 * job. SIGKILL guarantees the child is gone before the caller's `finally`
 * removes the shared workdir it is writing into.
 */
async function execFileUnderDeadline(file: string, args: string[], signal?: AbortSignal) {
  const pending = execFileAsync(file, args, { signal });
  const child = (pending as Partial<{ child: ChildProcess }>).child;
  const onAbort = () => child?.kill('SIGKILL');
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await pending;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

interface Clip {
  url?: string;
  fileId?: string;
  trimStart?: number;
  trimEnd?: number;
}

interface Transition {
  type: string;
  duration?: number;
}

const MAX_CLIPS = 6;
const MAX_CLIP_SIZE = 500 * 1024 * 1024;
const MAX_TOTAL_SIZE = 1024 * 1024 * 1024;

/**
 * A File row resolved to the object to read plus the folder that decides which
 * storage adapter owns it. `folderId` is required (not optional) so callers
 * cannot silently fall back to base storage again.
 */
export interface ResolvedClipFile {
  path: string;
  folderId: string | null;
  storageProviderId?: string | null;
  fileSize?: number;
}

const TRANSITION_MAP: Record<string, string> = {
  fade: 'fade',
  'xfade-wipe': 'wiperight',
  dissolve: 'dissolve',
  fadegrayscale: 'fadegrayscale',
  pixelize: 'pixelize',
  radial: 'radial',
};

async function readStoredClipCapped(
  adapter: {
    readFile(pathOrKey: string): Promise<Buffer>;
    readFileStream?(pathOrKey: string): Promise<unknown>;
  },
  path: string,
  maxBytes: number,
  tooLargeReason: string,
): Promise<Buffer> {
  // Stream stored objects through the owning adapter so a File row whose
  // fileSize metadata is stale/underreported cannot force a full unbounded
  // buffer allocation. Lightweight adapter doubles that only implement
  // readFile keep working with a post-read bound.
  if (typeof adapter.readFileStream === 'function') {
    const stream = (await adapter.readFileStream(path)) as AsyncIterable<Uint8Array> & {
      destroy?: () => void;
    };
    try {
      return await readResponseCapped(
        {
          body: stream,
          arrayBuffer: async () => {
            throw new Error('Expected a stream for stored clip read');
          },
        },
        maxBytes,
        tooLargeReason,
      );
    } catch (err) {
      stream.destroy?.();
      throw err;
    }
  }

  const buffer = await adapter.readFile(path);
  if (buffer.length > maxBytes) {
    throw new Error(tooLargeReason);
  }
  return buffer;
}

async function resolveClipBuffer(
  clip: Clip,
  index: number,
  orgId: string,
  storageService: StorageService,
  resolveFileId: (fileId: string) => Promise<ResolvedClipFile>,
  maxBytes: number,
  tooLargeReason: string,
): Promise<Buffer> {
  if (clip.fileId) {
    // Resolve the adapter from the File's provenance: the clip may live in a
    // BYO-mounted folder, and platform storage would not contain its bytes.
    const file = await resolveFileId(clip.fileId);
    // Reject oversized stored clips from their metadata before allocating
    // anything. maxBytes already reflects the tighter of the per-clip cap and
    // the remaining aggregate budget.
    if (
      typeof file.fileSize === 'number' &&
      Number.isFinite(file.fileSize) &&
      file.fileSize > maxBytes
    ) {
      throw new Error(tooLargeReason);
    }
    const { adapter } = await storageService.resolveAdapterForFile(file, orgId);
    return readStoredClipCapped(adapter, file.path, maxBytes, tooLargeReason);
  }

  if (clip.url) {
    const response = await safeFetch(clip.url);
    if (!response.ok) {
      throw new Error(
        `Failed to fetch clip ${index + 1}: ${response.status} ${response.statusText}`,
      );
    }
    // Content-Length is advisory (absent on chunked responses, spoofable), so
    // it is only an early-out. Read the body with a running byte cap that also
    // accounts for the remaining total budget and abort mid-transfer instead
    // of buffering an arbitrarily large clip and rejecting it afterwards.
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > maxBytes) {
      throw new Error(tooLargeReason);
    }
    return readResponseCapped(response, maxBytes, tooLargeReason);
  }

  throw new Error(`Clip ${index + 1} must have either url or fileId`);
}

async function trimClip(
  buffer: Buffer,
  trimStart: number | undefined,
  trimEnd: number | undefined,
  workDir: string,
  clipIdx: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const inputPath = join(workDir, `trim_in_${clipIdx}.mp4`);
  const outputPath = join(workDir, `trim_out_${clipIdx}.mp4`);
  await writeFile(inputPath, buffer);

  const args: string[] = ['-y', '-i', inputPath];
  if (trimStart !== undefined) {
    args.push('-ss', String(trimStart));
  }
  if (trimEnd !== undefined) {
    args.push('-to', String(trimEnd));
  }
  args.push('-c', 'copy', outputPath);

  try {
    await execFileUnderDeadline('ffmpeg', args, signal);
    return await readFile(outputPath);
  } finally {
    try {
      await unlink(inputPath);
    } catch {
      /* ignore */
    }
    try {
      await unlink(outputPath);
    } catch {
      /* ignore */
    }
  }
}

async function getVideoDuration(filePath: string, signal?: AbortSignal): Promise<number> {
  const probe = async (extraArgs: string[]): Promise<number | undefined> => {
    const result = await execFileUnderDeadline(
      'ffprobe',
      [
        '-v',
        'error',
        ...extraArgs,
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      signal,
    );
    const parsed = parseFloat(execFileStdout(result).trim());
    if (!Number.isNaN(parsed) && parsed > 0) {
      return parsed;
    }
    return undefined;
  };

  try {
    const streamDuration = await probe([
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=duration',
    ]);
    if (streamDuration !== undefined) {
      return streamDuration;
    }
  } catch {
    /* fall through to format duration */
  }

  try {
    const formatDuration = await probe(['-show_entries', 'format=duration']);
    if (formatDuration !== undefined) {
      return formatDuration;
    }
  } catch {
    /* fall through to error */
  }

  throw new Error(`Could not determine duration for ${filePath}`);
}

/**
 * Probe a local clip for an audio stream. A clip without one must not be
 * referenced as `[i:a]`: ffmpeg aborts with "Stream specifier ':a' matches no
 * streams". Unprobeable inputs resolve true so ffmpeg surfaces the real error
 * instead of silently muting a clip that may have audio.
 */
async function hasAudioStream(filePath: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const result = await execFileUnderDeadline(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'a',
        '-show_entries',
        'stream=index',
        '-of',
        'csv=p=0',
        filePath,
      ],
      signal,
    );
    return execFileStdout(result).trim().length > 0;
  } catch {
    return true;
  }
}

export interface LocalMergeInput {
  /** Absolute (or workdir-relative, resolved by caller) path to a raw clip file. */
  path: string;
  trimStart?: number;
  trimEnd?: number;
}

/**
 * Pure ffmpeg trim + xfade/acrossfade merge over already-resolved LOCAL files. No storage
 * or network access — this is the portion that runs inside the Podman render worker (and
 * in-process as a fallback). Writes the merged result to `outputPath`.
 */
export async function mergeLocalFiles(
  inputs: LocalMergeInput[],
  transitions: Transition[],
  workDir: string,
  outputPath: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  if (inputs.length === 0) {
    throw new Error('At least one clip is required');
  }
  if (inputs.length > MAX_CLIPS) {
    throw new Error(`Maximum ${MAX_CLIPS} clips allowed`);
  }

  const tempFiles: string[] = [];
  for (let i = 0; i < inputs.length; i++) {
    throwIfAborted(signal);
    let buffer = await readFile(inputs[i].path);
    if (inputs[i].trimStart !== undefined || inputs[i].trimEnd !== undefined) {
      buffer = await trimClip(
        buffer,
        inputs[i].trimStart,
        inputs[i].trimEnd,
        workDir,
        i,
        signal,
      );
    }
    const tempPath = join(workDir, `clip_${i}.mp4`);
    await writeFile(tempPath, buffer);
    tempFiles.push(tempPath);
  }

  if (tempFiles.length === 1) {
    await execFileUnderDeadline(
      'ffmpeg',
      ['-y', '-i', tempFiles[0], '-c', 'copy', outputPath],
      signal,
    );
    return;
  }

  const ffmpegInputs: string[] = [];
  for (const tf of tempFiles) {
    ffmpegInputs.push('-i', tf);
  }

  const durations: number[] = [];
  const audioStreams: boolean[] = [];
  for (const tf of tempFiles) {
    throwIfAborted(signal);
    durations.push(await getVideoDuration(tf, signal));
    audioStreams.push(await hasAudioStream(tf, signal));
  }

  const filterParts: string[] = [];
  // A source with no audio track gets generated silence of the same duration,
  // so acrossfade can mix silent and audible clips without referencing a
  // nonexistent stream.
  for (let i = 0; i < tempFiles.length; i++) {
    if (!audioStreams[i]) {
      filterParts.push(
        `anullsrc=r=48000:cl=stereo,atrim=end=${durations[i]},asetpts=PTS-STARTPTS[sil${i}]`,
      );
    }
  }

  const audioInput = (i: number): string => (audioStreams[i] ? `[${i}:a]` : `[sil${i}]`);

  let lastVideo = '[0:v]';
  let lastAudio = audioInput(0);

  for (let i = 1; i < tempFiles.length; i++) {
    const transIdx = i - 1;
    const transition = transitions[transIdx];
    const duration = transition?.duration ?? 0.5;
    const effect = TRANSITION_MAP[transition?.type || 'fade'] || 'fade';

    // Offset for the transition between clip i-1 and clip i is the sum of all
    // clip durations up to and including clip i-1, minus the sum of all transition
    // durations up to and including this transition.
    let offset = 0;
    for (let j = 0; j < i; j++) {
      offset += durations[j];
    }
    for (let j = 0; j <= transIdx; j++) {
      const priorDuration = transitions[j]?.duration ?? 0.5;
      offset -= priorDuration;
    }

    const vidOut = `[v${i}]`;
    const audOut = `[a${i}]`;

    filterParts.push(
      `${lastVideo}[${i}:v]xfade=transition=${effect}:duration=${duration}:offset=${offset}${vidOut}`,
    );
    filterParts.push(`${lastAudio}${audioInput(i)}acrossfade=d=${duration}${audOut}`);

    lastVideo = vidOut;
    lastAudio = audOut;
  }

  await execFileUnderDeadline('ffmpeg', [
    '-y',
    ...ffmpegInputs,
    '-filter_complex',
    // FFmpeg 5.1 (the production image) parses a trailing `;` as an empty
    // filter and fails with "No such filter: ''". Separate the pieces instead
    // of terminating each one.
    filterParts.join(';'),
    // Filtergraph outputs are addressed by their bracketed labels; a bare
    // `-map v1` is an input stream specifier and ffmpeg fails with
    // "Stream map 'v1' matches no streams".
    '-map',
    lastVideo,
    '-map',
    lastAudio,
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '23',
    '-c:a',
    'aac',
    outputPath,
  ], signal);
}

/**
 * Resolve clips (storage/URL) into raw files in `workDir` and return their local-merge
 * inputs. This is the host-side step (keeps storage creds out of the render container).
 * Enforces per-clip and total size caps.
 */
export async function resolveClipsToFiles(
  clips: Clip[],
  orgId: string,
  storageService: StorageService,
  resolveFileId: (fileId: string) => Promise<ResolvedClipFile>,
  workDir: string,
): Promise<LocalMergeInput[]> {
  if (clips.length === 0) {
    throw new Error('At least one clip is required');
  }
  if (clips.length > MAX_CLIPS) {
    throw new Error(`Maximum ${MAX_CLIPS} clips allowed`);
  }

  const out: LocalMergeInput[] = [];
  let totalSize = 0;
  for (let i = 0; i < clips.length; i++) {
    // Bound the download by the tighter of the per-clip cap and what is left
    // of the total budget, so a stream is stopped mid-transfer rather than
    // buffered and rejected afterwards.
    const remainingTotal = MAX_TOTAL_SIZE - totalSize;
    const limit = Math.min(MAX_CLIP_SIZE, remainingTotal);
    const tooLargeReason =
      remainingTotal < MAX_CLIP_SIZE
        ? 'Total clip size exceeds 1 GB limit'
        : `Clip ${i + 1} exceeds 500 MB limit`;
    const buffer = await resolveClipBuffer(
      clips[i],
      i,
      orgId,
      storageService,
      resolveFileId,
      limit,
      tooLargeReason,
    );
    if (buffer.length > MAX_CLIP_SIZE) {
      throw new Error(`Clip ${i + 1} exceeds 500 MB limit`);
    }
    totalSize += buffer.length;
    if (totalSize > MAX_TOTAL_SIZE) {
      throw new Error('Total clip size exceeds 1 GB limit');
    }
    const rawPath = join(workDir, `raw_${i}.mp4`);
    await writeFile(rawPath, buffer);
    out.push({ path: rawPath, trimStart: clips[i].trimStart, trimEnd: clips[i].trimEnd });
  }
  return out;
}

/**
 * Back-compat one-shot merge (resolve + merge in-process). Retained for the in-process
 * fallback path and any existing callers.
 */
export async function mergeClips(
  clips: Clip[],
  transitions: Transition[],
  orgId: string,
  storageService: StorageService,
  resolveFileId: (fileId: string) => Promise<ResolvedClipFile>,
  signal?: AbortSignal,
): Promise<Buffer> {
  const tmpDir = await mkdtemp(join(tmpdir(), 'replicate-merge-'));
  try {
    const inputs = await resolveClipsToFiles(
      clips,
      orgId,
      storageService,
      resolveFileId,
      tmpDir,
    );
    const outputPath = join(tmpDir, 'merged.mp4');
    await mergeLocalFiles(inputs, transitions, tmpDir, outputPath, signal);
    return await readFile(outputPath);
  } finally {
    try {
      await rm(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
