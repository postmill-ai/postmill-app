import {
  MediaCredentialOptions,
  SafeFetchPort,
  mediaUpstreamError,
  resolveApiKey,
} from '@postmill-ai/provider-kernel';

const PROVIDER = { identifier: 'heygen', name: 'HeyGen' } as const;
const API_BASE = 'https://api.heygen.com';
const MAX_CATALOG_PAGES = 100;
const CATALOG_TIMEOUT_MS = 120_000;

export interface HeyGenAvatarLook {
  id: string;
  name: string;
  gender: string | null;
  previewImageUrl: string | null;
}

export interface HeyGenVoice {
  id: string;
  name: string;
  language: string | null;
  gender: string | null;
  previewUrl: string | null;
}

export interface HeyGenDimension {
  width: number;
  height: number;
}

export function heyGenHeaders(apiKey: string): Record<string, string> {
  if (!apiKey) throw new Error('HeyGen API key is required');
  return {
    accept: 'application/json',
    'content-type': 'application/json',
    'x-api-key': apiKey,
  };
}

function credentialHeaders(options?: MediaCredentialOptions): Record<string, string> {
  const apiKey = resolveApiKey(options);
  if (!apiKey) throw new Error('HeyGen API key is required');
  return heyGenHeaders(apiKey);
}

async function listCatalogPages<T>(
  fetch: SafeFetchPort,
  path: string,
  options: MediaCredentialOptions | undefined,
  operation: 'video' | 'audio',
  mapItem: (item: unknown) => T | null,
): Promise<T[]> {
  const headers = credentialHeaders(options);
  const items: T[] = [];
  const seenTokens = new Set<string>();
  let token: string | null = null;

  for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
    const params = new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '');
    if (token) params.set('token', token);
    const res = await fetch(`${API_BASE}${path.split('?')[0]}?${params.toString()}`, {
      headers,
      timeoutMs: CATALOG_TIMEOUT_MS,
    });
    if (!res.ok) throw await mediaUpstreamError(PROVIDER, res, operation);
    const body = (await res.json()) as {
      data?: unknown;
      has_more?: boolean;
      next_token?: string | null;
    };
    if (!Array.isArray(body.data)) throw new Error('HeyGen returned an invalid catalog response');
    for (const item of body.data) {
      const mapped = mapItem(item);
      if (mapped) items.push(mapped);
    }
    if (!body.has_more || !body.next_token) return items;
    if (seenTokens.has(body.next_token)) throw new Error('HeyGen returned a repeated pagination token');
    seenTokens.add(body.next_token);
    token = body.next_token;
  }

  throw new Error('HeyGen catalog exceeded the pagination limit');
}

export async function listHeyGenAvatarLooks(
  fetch: SafeFetchPort,
  options?: MediaCredentialOptions,
): Promise<HeyGenAvatarLook[]> {
  const looks = await listCatalogPages(
    fetch,
    '/v3/avatars/looks?limit=50',
    options,
    'video',
    (item): HeyGenAvatarLook | null => {
      const look = item as {
        id?: string;
        name?: string;
        gender?: string | null;
        preview_image_url?: string | null;
        status?: string | null;
      };
      if (!look?.id || (look.status && look.status !== 'completed')) return null;
      return {
        id: look.id,
        name: look.name || look.id,
        gender: look.gender || null,
        previewImageUrl: look.preview_image_url || null,
      };
    },
  );
  return [...new Map(looks.map((look) => [look.id, look])).values()];
}

export async function listHeyGenVoices(
  fetch: SafeFetchPort,
  options?: MediaCredentialOptions,
): Promise<HeyGenVoice[]> {
  const mapVoice = (item: unknown): HeyGenVoice | null => {
    const voice = item as {
      voice_id?: string;
      name?: string;
      language?: string | null;
      gender?: string | null;
      preview_audio_url?: string | null;
      status?: string;
    };
    if (!voice?.voice_id || voice.status !== 'ACTIVE') return null;
    return {
      id: voice.voice_id,
      name: voice.name || voice.voice_id,
      language: voice.language || null,
      gender: voice.gender || null,
      previewUrl: voice.preview_audio_url || null,
    };
  };
  const privateVoices = await listCatalogPages(
    fetch,
    '/v3/models/audio/voices?type=private&limit=100',
    options,
    'audio',
    mapVoice,
  );
  const publicVoices = await listCatalogPages(
    fetch,
    '/v3/models/audio/voices?type=public&limit=50',
    options,
    'audio',
    mapVoice,
  );
  const voices = new Map(privateVoices.map((voice) => [voice.id, voice]));
  for (const voice of publicVoices) {
    if (!voices.has(voice.id)) voices.set(voice.id, voice);
  }
  return [...voices.values()];
}

export function heyGenVideoOutput(dimension?: HeyGenDimension): {
  aspect_ratio: '16:9' | '9:16' | '4:5' | '5:4' | '1:1';
  resolution: '720p' | '1080p' | '4k';
} {
  const { width, height } = dimension || { width: 1280, height: 720 };
  const ratio = width / height;
  const aspects = [
    { value: '16:9' as const, ratio: 16 / 9 },
    { value: '9:16' as const, ratio: 9 / 16 },
    { value: '4:5' as const, ratio: 4 / 5 },
    { value: '5:4' as const, ratio: 5 / 4 },
    { value: '1:1' as const, ratio: 1 },
  ];
  const aspect = aspects.reduce((closest, candidate) =>
    Math.abs(candidate.ratio - ratio) < Math.abs(closest.ratio - ratio) ? candidate : closest,
  );
  const shortEdge = Math.min(width, height);
  return {
    aspect_ratio: aspect.value,
    resolution: shortEdge > 1080 ? '4k' : shortEdge > 720 ? '1080p' : '720p',
  };
}
