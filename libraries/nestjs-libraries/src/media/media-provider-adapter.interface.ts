// Single source of truth for these types is now the provider kernel
// (`libraries/providers/kernel/src/domains/media.ts`). They are re-exported here
// so existing consumers (services, registry, controllers, specs) keep their
// `@postmill-ai/nestjs-libraries/media/media-provider-adapter.interface` import path
// working unchanged. The legacy `MediaProviderAdapter` name maps to the kernel's
// `MediaCapability` (identical shape).
export type {
  MediaProviderAdapter,
  MediaProviderCapabilities,
  MediaArtifactMetadata,
  MediaGenerationResult,
  MediaInputValue,
  MediaCredentialField,
  MediaCredentialOptions,
  MediaPollOptions,
  MediaGenerateOptions,
  MediaJobSubmission,
  MediaPollResult,
  MediaSlideshowResult,
  MediaOperation,
  MediaModelOption,
} from '@postmill-ai/provider-kernel';

export { resolveApiKey } from '@postmill-ai/provider-kernel';
