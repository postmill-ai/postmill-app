export interface MediaProviderCapabilities {
  image: boolean;
  video: boolean;
  audio: boolean;
  avatar: boolean;
  tts: boolean;
  stt: boolean;
  upscale: boolean;
  bgRemove: boolean;
  inpaint: boolean;
  outpaint: boolean;

  // Extended operation taxonomy for tenant media defaults.
  videoBg?: boolean;
  videoUpscale?: boolean;
  videoToVideo?: boolean;

  /**
   * Whether video generation can honour a requested output orientation
   * (`MediaGenerateOptions.aspectRatio` / `aspect`). Omitted means yes.
   * Source/avatar-driven adapters whose frame is fixed by the input (D-ID,
   * Tavus, Higgsfield, Stability image-to-video, Reel.Farm) and providers with
   * no aspect/size request parameter (MiniMax) set this to false so the public
   * API can report `outputOrientationApplied: false` instead of silently
   * implying the request changed the output.
   *
   * This is the provider-wide default; per-request exceptions (e.g. an
   * image-to-video model that has no aspect parameter) are decided by
   * `videoOrientationApplies()`.
   */
  videoOrientation?: boolean;
}

export interface MediaArtifactMetadata {
  provider?: string;
  model?: string;
  mime?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
  fps?: number;
  seed?: number;
  costUsd?: number;
  provenance?: string;
  prompt?: string;
  source?: string;
  /**
   * Hidden-from-library marker (e.g. 'design-preview'): the file listing
   * excludes rows whose metadata carries any `internal` value.
   */
  internal?: string;
  segments?: { start: number; end: number; text: string }[];
}

export interface MediaGenerationResult {
  multi: boolean;
  image?: string;
  images?: string[];
  metadata?: MediaArtifactMetadata;
}

export type MediaInputValue = string | number | boolean;

// Per-provider credential schema for the Settings → Media modal. Most providers need a
// single API key (the modal's default) and omit this; multi-field providers (e.g. Google
// Vertex: project + location + service-account JSON) declare their fields here so the modal
// renders them dynamically. Mirrors the AI provider's `AiCredentialField`.
export interface MediaCredentialField {
  key: string;
  label: string;
  type: 'string' | 'password' | 'textarea';
  required: boolean;
  placeholder?: string;
  help?: string;
}

// Resolve a single API key from the per-call credential options, tolerating the common
// credential map key names. Shared by every single-key media adapter.
export function resolveApiKey(options?: MediaCredentialOptions): string | undefined {
  return (
    options?.apiKey ||
    options?.credentials?.apiKey ||
    options?.credentials?.key ||
    options?.credentials?.token ||
    undefined
  );
}

export interface MediaCredentialOptions {
  apiKey?: string;
  credentials?: Record<string, string>;
}

// Optional poll-time context for adapters whose status endpoint returns a
// different result shape per operation (e.g. Replicate STT returns transcript
// text instead of an artifact URL).
export interface MediaPollOptions extends MediaCredentialOptions {
  operation?: string;
}

export interface MediaGenerateOptions extends MediaCredentialOptions {
  model?: string;
  size?: string;
  // Coarse aspect hint ('square' | 'wide' | 'tall') for callers that don't know
  // provider-specific size tokens. Each adapter maps it to its closest supported
  // size/aspect parameter; adapters without aspect support silently ignore it.
  // An explicit `size` always wins over `aspect`.
  aspect?: 'square' | 'wide' | 'tall';
  n?: number;
  quality?: string;
  version?: string;
  aspectRatio?: string;
  loop?: boolean;
  durationSeconds?: number;
  avatarId?: string;
  sourceUrl?: string;
  voice?: string;
  voiceId?: string;
  /**
   * Free-form delivery instructions for TTS models that accept them
   * (gpt-4o-mini-tts `instructions`). Adapters on models without the concept
   * silently ignore it — never forward it to an endpoint that rejects unknown
   * fields (tts-1 / tts-1-hd).
   */
  instructions?: string;
  format?: string;
  mimeType?: string;
  scale?: number;
  voiceSettings?: { stability?: number; similarityBoost?: number };
  webhookUrl?: string;
  input?: Record<string, MediaInputValue>;
}

/**
 * Resolve the request-scoped source media URL for a generation call.
 *
 * The media defaults path (`AiDefaultsService.imageToVideo` / `videoToVideo` and the
 * public API) passes the current request's source as the top-level `sourceUrl`, while
 * the org's saved default tunables travel separately as `input`. Saved defaults can
 * never contain the current request's source — the defaults validator strips every
 * media-input field — so `sourceUrl` MUST win over any `input` value. The studio path
 * is the reverse: the media picker writes the source directly into a native `input`
 * field and does not set `sourceUrl`, so `input` is the fallback.
 *
 * Adapters use the returned value in their provider-native source field (for example
 * `img_url`, `image_uri`, `start_image_url`, or `frame_image`). Returning `undefined`
 * means the request carried no source at all.
 */
export function resolveSourceUrl(
  options: Pick<MediaGenerateOptions, 'sourceUrl' | 'input'> | undefined,
  nativeFields: readonly string[],
): string | undefined {
  const requestSource = options?.sourceUrl;
  if (typeof requestSource === 'string' && requestSource.trim()) {
    return requestSource;
  }
  for (const field of nativeFields) {
    const value = options?.input?.[field];
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
  }
  return undefined;
}

export interface MediaJobSubmission {
  jobId: string;
  artifactUrl?: string;
  metadata?: MediaArtifactMetadata;
}

export interface MediaSlideshowResult {
  slides: string[];
}

export interface MediaPollResult {
  status: 'pending' | 'completed' | 'failed';
  artifactUrl?: string;
  // Inline text result for text-producing operations (STT transcripts). When
  // present on a completed poll the lifecycle stores it as a document rather
  // than downloading artifactUrl.
  text?: string;
  segments?: { text: string; start?: number; end?: number }[];
  slideshow?: MediaSlideshowResult;
  // Additional finished artifacts from the SAME generation (e.g. Suno returns 2 clips). The
  // primary lands as the job's artifact; each extra is landed by the lifecycle as its own
  // sibling completed job (one render-queue card / File row per clip). Generic — any adapter
  // that produces multiple artifacts per job may populate this.
  extraArtifactUrls?: string[];
  error?: string;
  metadata?: MediaArtifactMetadata;
}

export type MediaOperation = 'image' | 'video' | 'audio';

// Canonical outpainting modes. Each adapter maps these onto its provider-specific
// tokens (e.g. Replicate flux-fill-pro's `outpaint` select values); callers never
// send provider vocabulary across the API boundary.
export type OutpaintMode =
  | 'zoom-1.5x'
  | 'zoom-2x'
  | 'make-square'
  | 'left'
  | 'right'
  | 'top'
  | 'bottom';

export const OUTPAINT_MODES: OutpaintMode[] = [
  'zoom-1.5x',
  'zoom-2x',
  'make-square',
  'left',
  'right',
  'top',
  'bottom',
];

export const OUTPAINT_BACKGROUND_PROMPT =
  'Extend only the existing background beyond the original image boundaries. Seamlessly continue the surrounding colors, gradients, lighting, shadows, perspective, and texture. Preserve the original subject and composition. Unless explicitly requested below, do not add text, letters, logos, watermarks, people, products, props, or any other new objects or foreground elements.';

export const buildOutpaintPrompt = (prompt?: string): string => {
  const guidance = prompt?.trim();
  return guidance
    ? `${OUTPAINT_BACKGROUND_PROMPT}\n\nAdditional guidance for the new background only: ${guidance}`
    : OUTPAINT_BACKGROUND_PROMPT;
};

export interface MediaModelOption {
  id: string;
  label: string;
}

export interface MediaTestConnectionResult {
  ok: boolean;
  message: string;
}

export interface MediaCapability {
  readonly identifier: string;
  readonly name: string;
  readonly capabilities: MediaProviderCapabilities;
  readonly credentialFields?: MediaCredentialField[];

  generateImage(prompt: string, options?: MediaGenerateOptions): Promise<MediaGenerationResult>;
  generateVideo(prompt: string, options?: MediaGenerateOptions): Promise<MediaJobSubmission>;
  generateAudio(prompt: string, options?: MediaGenerateOptions): Promise<MediaJobSubmission>;
  generateAvatar(prompt: string, options?: MediaGenerateOptions): Promise<MediaJobSubmission>;

  /**
   * Whether this adapter can honour a requested output orientation for the
   * specific model/operation in `options`. Only consulted when the provider's
   * `capabilities.videoOrientation` is not false. Return false for a request
   * whose selected model/operation has no aspect/size input (e.g. Kling/fal/
   * Wan/Qwen image-to-video, a Replicate/ElevenLabs/fal model that does not
   * declare `aspect_ratio`, or a Replicate image-to-video model that ignores it
   * once a source image is supplied); the caller then sends no orientation settings and
   * reports `outputOrientationApplied: false` instead of pretending it applied.
   */
  videoOrientationApplies?(options: MediaGenerateOptions): boolean;

  pollJob?(jobId: string, options?: MediaPollOptions): Promise<MediaPollResult>;
  listModels?(operation: MediaOperation, options?: MediaCredentialOptions): Promise<MediaModelOption[]>;
  testConnection?(options?: MediaCredentialOptions): Promise<MediaTestConnectionResult>;

  textToSpeech?(text: string, options?: MediaGenerateOptions): Promise<Buffer | string>;
  speechToText?(audio: Buffer, options?: MediaGenerateOptions): Promise<string>;
  speechToTextWords?(audio: Buffer, options?: MediaGenerateOptions): Promise<{ text: string; words: { word: string; start: number; end: number }[] }>;
  upscaleImage?(imageUrl: string, options?: MediaGenerateOptions): Promise<string>;
  removeBackground?(imageUrl: string, options?: MediaGenerateOptions): Promise<string>;
  inpaintImage?(imageUrl: string, maskUrl: string, prompt: string, options?: MediaGenerateOptions): Promise<string>;
  outpaintImage?(imageUrl: string, mode: OutpaintMode, prompt?: string, options?: MediaGenerateOptions): Promise<string>;

  listVoices?(options?: MediaCredentialOptions): Promise<Array<{ id: string; label: string; previewUrl?: string }>>;
  upscaleVideo?(videoUrl: string, options?: MediaGenerateOptions): Promise<MediaJobSubmission>;
  removeVideoBackground?(videoUrl: string, options?: MediaGenerateOptions): Promise<MediaJobSubmission>;
}

// Legacy alias: the per-org media-generation provider contract was historically named
// `MediaProviderAdapter` in nestjs-libraries. The kernel `MediaCapability` is the identical
// shape; consumers keep the old name via this alias (re-exported by the legacy interface).
export type MediaProviderAdapter = MediaCapability;
