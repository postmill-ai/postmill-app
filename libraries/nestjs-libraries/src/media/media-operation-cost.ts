import type { MediaOperation } from '@postmill-ai/nestjs-libraries/ai/governance/media-operation.types';

// Rough default per-operation USD cost. The @reaatech/media-pipeline-mcp-cost ledger
// records the `usd` it is given (it carries no pricing table), so the facade supplies
// these estimates. They populate AIMediaJob.costUsd and feed the §6 budget view as the
// $-denominated layer on top of the count-based credit allowance (§6.4).
//
// Also the conservative fallback for a media path with no per-model price (e.g. a
// community Replicate model outside its price table): budget admission and the spend
// row use the operation's default so the run still consumes headroom.
export const OPERATION_COST_USD: Record<MediaOperation, number> = {
  image: 0.04,
  video: 0.5,
  audio: 0.1,
  avatar: 0.5,
  upscale: 0.01,
  'bg-remove': 0.01,
  inpaint: 0.02,
  outpaint: 0.05,
  tts: 0.015,
  stt: 0.01,
  'focal-point': 0.005,
  slide: 0.5,
  caption: 0.05,
  'video-bg': 0.5,
  'video-upscale': 0.5,
};

/** The four operations the Replicate Studio runner exposes, with facade defaults. */
export const REPLICATE_OPERATION_COST_USD = {
  image: OPERATION_COST_USD.image,
  video: OPERATION_COST_USD.video,
  audio: OPERATION_COST_USD.audio,
  stt: OPERATION_COST_USD.stt,
} as const;

export type ReplicateOperationCost = keyof typeof REPLICATE_OPERATION_COST_USD;
