// Route inventory for the crawl/audit specs.
//
// Dynamic segments are TOKENS, not seeded IDs: `resolveRoutes()` reads the
// organization's real campaigns / brands / share token / user id from the
// backend at run time. Hard-coding IDs made the crawl flag every seeded entity
// after a reseed (KAN-436). The static route set is the crawlable v1.7.0 surface;
// legacy/dead URLs (e.g. /p/:id, /provider/add) are intentionally not listed.
import type { APIRequestContext } from '@playwright/test';

export interface RouteDef {
  name: string;
  path: string;
  area: string;
  /** Public/auth route — crawl WITHOUT a session; do not flag REDIRECTED_TO_AUTH. */
  publicRoute?: boolean;
  expectsContent?: boolean;
  minActionables?: number;
  /** Element visibility is RBAC/tier gated — a member/free persona may see fewer/no actionables. */
  memberGated?: boolean;
  /** Free-form annotation for a route that intentionally redirects/aliases another. */
  note?: string;
}

/** Frontend base — overridden by Playwright baseURL; kept for URL display stripping. */
export const BASE = process.env.E2E_BASE || 'http://localhost:4200';

export function resolveBackendOrigin(
  baseURL: string | undefined,
  configuredOrigin = process.env.E2E_BACKEND_ORIGIN,
): string {
  if (configuredOrigin) return configuredOrigin.replace(/\/+$/, '');
  const frontendOrigin = new URL(baseURL || 'https://app.postmill.ai').origin;
  return frontendOrigin === 'https://app.postmill.ai'
    ? 'https://api.postmill.ai'
    : 'http://localhost:3000';
}

const TOKEN = {
  campaign: '__CAMPAIGN_ID__',
  campaignShare: '__CAMPAIGN_SHARE_TOKEN__',
  brand: '__BRAND_ID__',
  user: '__USER_ID__',
} as const;

export interface RouteFixtures {
  campaignId?: string;
  campaignShareToken?: string;
  brandId?: string;
  userId?: string;
}

async function getJson(request: APIRequestContext, origin: string, path: string): Promise<any | null> {
  let res;
  try {
    res = await request.get(`${origin}${path}`, {
      headers: { Accept: 'application/json' },
      timeout: 15_000,
    });
  } catch (error) {
    throw new Error(`Route fixture request ${path} failed: ${String(error)}`);
  }
  // 403 (RBAC) and 402 (billing tier) are access denials: omit the routes.
  if (res.status() === 402 || res.status() === 403) return null;
  if (!res.ok()) {
    throw new Error(`Route fixture request ${path} returned HTTP ${res.status()}`);
  }
  try {
    return await res.json();
  } catch (error) {
    throw new Error(`Route fixture request ${path} returned invalid JSON: ${String(error)}`);
  }
}

/**
 * Resolve the seeded entities the route inventory depends on, through the
 * authenticated API (the browser context's cookies). Explicit RBAC and billing
 * denials and empty lists omit their routes; transport, auth, and protocol failures are fatal.
 */
export async function resolveFixtures(
  request: APIRequestContext,
  baseURL?: string,
): Promise<RouteFixtures> {
  const origin = resolveBackendOrigin(baseURL);
  const self = await getJson(request, origin, '/user/self');
  const campaigns = await getJson(request, origin, '/campaigns?limit=50');
  const brands = await getJson(request, origin, '/brands');

  if (self !== null && (typeof self?.id !== 'string' || !self.id)) {
    throw new Error('Route fixture request /user/self returned no user id');
  }
  if (campaigns !== null && !Array.isArray(campaigns)) {
    throw new Error('Route fixture request /campaigns?limit=50 returned a non-array response');
  }
  if (brands !== null && !Array.isArray(brands)) {
    throw new Error('Route fixture request /brands returned a non-array response');
  }

  let campaignId: string | undefined;
  let campaignShareToken: string | undefined;

  if (Array.isArray(campaigns) && campaigns.length) {
    const active = campaigns.find((c: any) => !c.archived) || campaigns[0];
    campaignId = active?.id;
    // Prefer the share-enabled campaign for both fixtures: it is the populated
    // one (posts/report data), while an empty always-on campaign renders less.
    // Share state is only present on the authenticated dashboard response.
    for (const candidate of [active, ...campaigns].filter(Boolean)) {
      if (campaignShareToken) break;
      const dashboard = await getJson(request, origin, `/campaigns/${candidate.id}/dashboard`);
      if (dashboard?.campaign?.shareEnabled && dashboard.campaign.shareToken) {
        campaignId = candidate.id;
        campaignShareToken = dashboard.campaign.shareToken;
      }
    }
  }

  return {
    campaignId,
    campaignShareToken,
    brandId: Array.isArray(brands)
      ? (brands.find((b: any) => b.isDefault) || brands[0])?.id
      : undefined,
    userId: self?.id,
  };
}

/** Build the crawlable route list, substituting fixtures and dropping unresolved tokens. */
export async function resolveRoutes(
  request: APIRequestContext,
  baseURL?: string,
): Promise<RouteDef[]> {
  const fixtures = await resolveFixtures(request, baseURL);
  const values: Record<string, string | undefined> = {
    [TOKEN.campaign]: fixtures.campaignId,
    [TOKEN.campaignShare]: fixtures.campaignShareToken,
    [TOKEN.brand]: fixtures.brandId,
    [TOKEN.user]: fixtures.userId,
  };

  return ROUTE_TEMPLATES.flatMap((route) => {
    const tokens = route.path.match(/__[A-Z_]+__/g) || [];
    if (tokens.some((token) => !values[token])) return [];
    let path = route.path;
    for (const [token, value] of Object.entries(values)) {
      if (value) path = path.replaceAll(token, value);
    }
    return [{ ...route, path }];
  });
}

const ROUTE_TEMPLATES: RouteDef[] = [
  {
    "name": "Home",
    "path": "/",
    "area": "dashboard",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 3,
    "memberGated": false
  },
  {
    "name": "agents",
    "path": "/agents",
    "area": "agents",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "analytics",
    "path": "/analytics",
    "area": "analytics",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "auth",
    "path": "/auth",
    "area": "auth",
    "publicRoute": true,
    "expectsContent": false,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "auth › activate",
    "path": "/auth/activate",
    "area": "auth",
    "publicRoute": true,
    "expectsContent": false,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "auth › activate › SEED-CODE",
    "path": "/auth/activate/SEED-CODE",
    "area": "auth",
    "publicRoute": true,
    "expectsContent": false,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "auth › forgot",
    "path": "/auth/forgot",
    "area": "auth",
    "publicRoute": true,
    "expectsContent": false,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "auth › forgot › SEED-TOKEN",
    "path": "/auth/forgot/SEED-TOKEN",
    "area": "auth",
    "publicRoute": true,
    "expectsContent": false,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "auth › login",
    "path": "/auth/login",
    "area": "auth",
    "publicRoute": true,
    "expectsContent": false,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "auth › login-required",
    "path": "/auth/login-required",
    "area": "auth",
    "publicRoute": true,
    "expectsContent": false,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "billing",
    "path": "/billing",
    "area": "billing",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "billing › lifetime",
    "path": "/billing/lifetime",
    "area": "billing",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "brands",
    "path": "/brands",
    "area": "brands",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "brands › knowledge",
    "path": "/brands/knowledge",
    "area": "brands",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "brands › brand",
    "path": "/brands/__BRAND_ID__",
    "area": "brands",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "brands › brand › kit",
    "path": "/brands/__BRAND_ID__/kit",
    "area": "brands",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "brands › brand › knowledge",
    "path": "/brands/__BRAND_ID__/knowledge",
    "area": "brands",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "brands › brand › voice",
    "path": "/brands/__BRAND_ID__/voice",
    "area": "brands",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "campaigns",
    "path": "/campaigns",
    "area": "campaigns",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "campaigns › campaign",
    "path": "/campaigns/__CAMPAIGN_ID__",
    "area": "campaigns",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "campaigns › campaign › report",
    "path": "/campaigns/__CAMPAIGN_ID__/report",
    "area": "campaigns",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "comments",
    "path": "/comments",
    "area": "comments",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "dashboard",
    "path": "/dashboard",
    "area": "dashboard",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 3,
    "memberGated": false
  },
  {
    "name": "err",
    "path": "/err",
    "area": "misc",
    "publicRoute": true,
    "expectsContent": false,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "files",
    "path": "/files",
    "area": "files",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media",
    "path": "/media",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › ai-designer",
    "path": "/media/ai-designer",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › azure",
    "path": "/media/azure",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › bedrock",
    "path": "/media/bedrock",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › black-forest-labs",
    "path": "/media/black-forest-labs",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › deepgram",
    "path": "/media/deepgram",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › deepinfra",
    "path": "/media/deepinfra",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › designer",
    "path": "/media/designer",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › did",
    "path": "/media/did",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › elevenlabs",
    "path": "/media/elevenlabs",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › fireworks",
    "path": "/media/fireworks",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › gateway",
    "path": "/media/gateway",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › genviral",
    "path": "/media/genviral",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › google-ai",
    "path": "/media/google-ai",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › groq",
    "path": "/media/groq",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › hedra",
    "path": "/media/hedra",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › heygen",
    "path": "/media/heygen",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › higgsfield",
    "path": "/media/higgsfield",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › ideogram",
    "path": "/media/ideogram",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › fal",
    "path": "/media/fal",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › kling-ai",
    "path": "/media/kling-ai",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › kling",
    "path": "/media/kling",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true,
    "note": "Legacy redirect to /media/fal"
  },
  {
    "name": "media › leonardo",
    "path": "/media/leonardo",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › ltx",
    "path": "/media/ltx",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › luma",
    "path": "/media/luma",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › minimax",
    "path": "/media/minimax",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › openai",
    "path": "/media/openai",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › openrouter",
    "path": "/media/openrouter",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › pika",
    "path": "/media/pika",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › qwen",
    "path": "/media/qwen",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › recraft",
    "path": "/media/recraft",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › reelfarm",
    "path": "/media/reelfarm",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › replicate",
    "path": "/media/replicate",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › runway",
    "path": "/media/runway",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › siliconflow",
    "path": "/media/siliconflow",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › stability-ai",
    "path": "/media/stability-ai",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › stock-audio",
    "path": "/media/stock-audio",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › stock-icons",
    "path": "/media/stock-icons",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › stock-photos",
    "path": "/media/stock-photos",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › stock-stickers",
    "path": "/media/stock-stickers",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › stock-vectors",
    "path": "/media/stock-vectors",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › stock-videos",
    "path": "/media/stock-videos",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › suno",
    "path": "/media/suno",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › tavus",
    "path": "/media/tavus",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › togetherai",
    "path": "/media/togetherai",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › vertex",
    "path": "/media/vertex",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › wan",
    "path": "/media/wan",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "media › xai",
    "path": "/media/xai",
    "area": "media",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": true
  },
  {
    "name": "posts",
    "path": "/posts",
    "area": "posts",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "posts › post",
    "path": "/posts/post",
    "area": "posts",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "profile › member",
    "path": "/profile/__USER_ID__",
    "area": "profile",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "inbox",
    "path": "/replies",
    "area": "comments",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "settings",
    "path": "/settings",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › ai",
    "path": "/settings/ai",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › ai › llm-providers",
    "path": "/settings/ai/llm-providers",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › ai › model-defaults",
    "path": "/settings/ai/model-defaults",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › ai › prompt-library",
    "path": "/settings/ai/prompt-library",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › ai › prompt-templates",
    "path": "/settings/ai/prompt-templates",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › approved-apps",
    "path": "/settings/approved-apps",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › autopost",
    "path": "/settings/autopost",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › broadcast",
    "path": "/settings/broadcast",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › channels",
    "path": "/settings/channels",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › content",
    "path": "/settings/content",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › content › ai-media",
    "path": "/settings/content/ai-media",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › content › content-packs",
    "path": "/settings/content/content-packs",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › content › media-defaults",
    "path": "/settings/content/media-defaults",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › content › sets",
    "path": "/settings/content/sets",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › content › signatures",
    "path": "/settings/content/signatures",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › developers",
    "path": "/settings/developers",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › shortlinks",
    "path": "/settings/shortlinks",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › storage",
    "path": "/settings/storage",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › storage › audit",
    "path": "/settings/storage/audit",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › storage › providers",
    "path": "/settings/storage/providers",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › storage › usage",
    "path": "/settings/storage/usage",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › team",
    "path": "/settings/team",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › vpn",
    "path": "/settings/vpn",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "settings › webhooks",
    "path": "/settings/webhooks",
    "area": "settings",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 2,
    "memberGated": true
  },
  {
    "name": "setup",
    "path": "/setup",
    "area": "onboarding",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": false
  },
  {
    "name": "share › campaign",
    "path": "/share/campaign/__CAMPAIGN_SHARE_TOKEN__",
    "area": "share",
    "publicRoute": true,
    "expectsContent": true,
    // The public report is read-only: it has content but no buttons/links.
    "minActionables": 0,
    "memberGated": false
  },
  {
    "name": "user › me",
    "path": "/user/me",
    "area": "profile",
    "publicRoute": false,
    "expectsContent": true,
    "minActionables": 1,
    "memberGated": false
  }
];

/**
 * Every route path must be declared once. The metadata-title audit used to generate one test
 * per ROUTES path, so a duplicate entry made Playwright reject the run at discovery time with
 * `duplicate test title "title present: /analytics"`. The crawl / exercise / a11y sweeps still
 * resolve ROUTE_TEMPLATES, so a duplicate would visit the same page twice and report every
 * finding twice. Validate at module load so `playwright test --list` fails fast and names the
 * offending path (KAN-220).
 */
function assertUniqueRoutePaths(routes: RouteDef[]): void {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const route of routes) {
    if (seen.has(route.path)) duplicates.add(route.path);
    seen.add(route.path);
  }
  if (duplicates.size) {
    throw new Error(`Duplicate route path(s) in ROUTE_TEMPLATES: ${[...duplicates].join(', ')}`);
  }
}

assertUniqueRoutePaths(ROUTE_TEMPLATES);

export const AREAS = ["dashboard","agents","analytics","auth","billing","brands","campaigns","comments","misc","files","onboarding","media","posts","profile","provider","settings","share"];
