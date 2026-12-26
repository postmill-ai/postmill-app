import { ProviderDomain } from './identity';

// Live-key verification status (ENHANCEMENTS_3 workstream E).
//
// A set of media/contentpack adapters were authored "source-grounded" — their request
// shapes and poll/parse logic were written against published API docs/SDK source, but
// never exercised against a real API key. The B4 recorded-fixture int-specs give us
// *request-shape regression* coverage, but they do NOT prove the shape matches a live
// endpoint. So `verified` here means **validated against a live key**, which this cohort
// still lacks — they surface a "Beta" badge in the settings UI until smoke-tested.
//
// Keys are `domain/providerId` (version-agnostic). Membership is intentionally narrow:
// only documented providers built without a live key, across AI, media and content packs.
export const BETA_PROVIDER_KEYS: ReadonlySet<string> = new Set<string>([
  // AI — OpenAI-compatible hub built without a live key
  'ai/demonroute',
  // Media — bespoke own-key studios built without a live key
  'media/beatapi',
  'media/wan',
  'media/higgsfield',
  'media/ltx',
  'media/reelfarm',
  'media/genviral',
  'media/google', // Google AI Studio (registry id `google`)
  'media/leonardo',
  'media/recraft',
  'media/ideogram',
  'media/vertex', // Veo/Imagen
  'media/qwen', // DashScope
  'media/did',
  'media/hedra',
  'media/tavus',
  'media/suno', // sunoapi.org music — built without a live key
  'media/fal', // Pika tabs
  // Media — AI-hub aggregators serving media via reused AI keys
  'media/togetherai',
  'media/siliconflow',
  'media/groq',
  'media/openrouter',
  'media/fireworks',
  'media/deepinfra',
  'media/gateway',
  'media/bedrock',
  'media/azure',
  // Content packs — premium BYOK, built without a live key
  'contentpack/vecteezy',
  'contentpack/envato',
  'contentpack/adobe-stock',
  'contentpack/magnific',
  // Social — self-hosted lbrynet daemon channel, built without a live daemon
  'social/odysee',
  // Social — unit-tested only; live-instance/key validation pending.
  // (gotosocial + matrix earned their badge-off via containerized live e2e;
  // akkoma/friendica ride the same live-proven Mastodon family base.)
  'social/misskey',
  'social/sharkey',
  'social/line',
  'social/discourse',
]);

/**
 * True when a provider is validated against a live key (i.e. NOT in the beta cohort).
 * Drives the catalog `verified` field and the settings "Beta" badge.
 */
export function isProviderVerified(
  domain: ProviderDomain,
  providerId: string
): boolean {
  return !BETA_PROVIDER_KEYS.has(`${domain}/${providerId}`);
}
