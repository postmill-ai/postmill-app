import { metadata as providerMetadata } from './metadata';
import {
  ContentPackCapability as ContentPackCapabilityContract,
  ContentPackCapabilityName as ContentPackCapability,
  ContentPackDailyCapError,
  ContentPackDownload,
  ProviderModule,
  SafeFetchPort,
  StockPhotoItem,
  StockSearchResponse,
  StockVectorItem,
} from '@postmill-ai/provider-kernel';

// Vecteezy Content API v1 (https://www.vecteezy.com/api-docs), Bearer API key.
//
//   GET /v1/resources?term=&content_type=&page=&per_page=
//     -> { page, last_page, per_page, total_resources, resources[], message }
//   GET /v1/resources/{id}
//     -> { id, content_type, title, file_types[], files_info[], dimensions, preview_url, … }
//   GET /v1/resources/{id}/download?file_type=
//     -> { url, requires_attribution, required_attribution_url, … }
//
// The v1 search contract has no contributor field, and its results carry only still
// image previews with nothing playable, so only photos + vectors are declared (free
// stock videos serve the videos capability). Results credit "Vecteezy" and link to
// the public resource page, and the download's attribution requirement is carried
// into the imported file.
const BASE_URL = 'https://api.vecteezy.com/v1';
const PER_PAGE = 20;
const PUBLIC_URL = 'https://www.vecteezy.com';

const CONTENT_TYPE: Record<string, string> = {
  photos: 'photo',
  vectors: 'vector',
};

// Public resource-page path segment (the id-only URL redirects to the slug URL).
const PAGE_SEGMENT: Record<string, string> = {
  photo: 'photo',
  png: 'photo',
  psd: 'photo',
  vector: 'vector-art',
  svg: 'vector-art',
};

// Download file_type per capability, ranked. Vecteezy requires `file_type` when a
// resource has more than one. Only importable types are listed: the import pipeline
// accepts raster/video/audio plus SVG (rasterized instead of stored raw), so EPS, AI
// and PSD downloads would burn a quota call and then fail with 415.
const PREFERRED_FILE_TYPES: Record<string, string[]> = {
  photos: ['jpg', 'jpeg', 'png'],
  vectors: ['svg', 'png', 'jpg', 'jpeg'],
};

export class VecteezyContentPack implements ContentPackCapabilityContract {
  readonly identifier = 'vecteezy';
  readonly name = 'Vecteezy';
  readonly capabilities: ContentPackCapability[] = ['photos', 'vectors'];

  constructor(private readonly _apiKey: string, private readonly _fetch: SafeFetchPort) {}

  private get _headers() {
    return { Authorization: `Bearer ${this._apiKey}`, Accept: 'application/json' };
  }

  async search(
    capability: ContentPackCapability,
    query: string,
    page: number = 1,
    filters?: Record<string, string>
  ): Promise<StockSearchResponse<any>> {
    const contentType = CONTENT_TYPE[capability];
    if (!contentType) {
      throw new Error(`Vecteezy does not support "${capability}"`);
    }

    const params = new URLSearchParams({
      term: query || '',
      content_type: contentType,
      page: String(page),
      per_page: String(PER_PAGE),
    });
    if (filters) {
      for (const [key, value] of Object.entries(filters)) {
        if (value) params.set(key, value);
      }
    }

    const res = await this._fetch(`${BASE_URL}/resources?${params}`, { headers: this._headers });
    if (res.status === 429) {
      throw new ContentPackDailyCapError('Vecteezy rate limit reached. Check your Vecteezy plan.');
    }
    if (!res.ok) {
      const text = await res.text().catch(() => 'Unknown error');
      throw new Error(`Vecteezy request failed: ${res.status} ${text}`);
    }

    const data = (await res.json()) as any;
    const items = Array.isArray(data?.resources) ? data.resources : [];
    const total = Number(data?.total_resources) || items.length;
    const perPage = Number(data?.per_page) || PER_PAGE;
    const lastPage = Number(data?.last_page);
    const totalPages =
      Number.isFinite(lastPage) && lastPage > 0 ? lastPage : Math.ceil(total / perPage);
    const mapper = this._mapperFor(capability);
    return {
      results: items.map(mapper),
      page,
      totalPages: Math.max(1, totalPages),
      configured: true,
      source: 'vecteezy',
    };
  }

  async resolveDownload(
    id: string,
    capability: ContentPackCapability = 'photos'
  ): Promise<ContentPackDownload> {
    const safeId = encodeURIComponent(id);
    if (!CONTENT_TYPE[capability]) {
      throw new Error(`Vecteezy does not support "${capability}"`);
    }

    // The download contract requires file_type when a resource has several, so ask
    // the resource endpoint which types are available before minting the URL.
    const fileType = this._pickFileType(capability, await this._resourceFileTypes(safeId));
    const query = fileType ? `?file_type=${encodeURIComponent(fileType)}` : '';

    const res = await this._fetch(`${BASE_URL}/resources/${safeId}/download${query}`, {
      headers: this._headers,
    });
    // The published spec documents 402 Quota Exceeded on this call; 429 is kept for
    // rate limiting. Both surface as the UI's "limit reached" 402, not a generic 502.
    if (res.status === 402 || res.status === 429) {
      throw new ContentPackDailyCapError(
        'Vecteezy quota or rate limit reached. Check your Vecteezy plan.'
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => 'Unknown error');
      throw new Error(`Vecteezy download failed: ${res.status} ${text}`);
    }

    const data = (await res.json()) as any;
    const url = data?.url || data?.inline_url;
    if (!url) {
      throw new Error('Vecteezy download response did not include a URL');
    }

    const attribution = data?.requires_attribution
      ? {
          provider: 'Vecteezy',
          requiresAttribution: true,
          ...(data.required_attribution_url
            ? { attributionUrl: data.required_attribution_url }
            : {}),
        }
      : undefined;

    return attribution ? { url, attribution } : { url };
  }

  private async _resourceFileTypes(id: string): Promise<string[]> {
    const res = await this._fetch(`${BASE_URL}/resources/${id}`, { headers: this._headers });
    // The published spec documents 402 Quota Exceeded on this call; 429 is kept for
    // rate limiting. Both surface as the UI's "limit reached" 402, not a generic 502.
    if (res.status === 402 || res.status === 429) {
      throw new ContentPackDailyCapError(
        'Vecteezy quota or rate limit reached. Check your Vecteezy plan.'
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => 'Unknown error');
      throw new Error(`Vecteezy resource lookup failed: ${res.status} ${text}`);
    }
    const data = (await res.json()) as any;
    return Array.isArray(data?.file_types)
      ? data.file_types.filter((type: unknown): type is string => typeof type === 'string')
      : [];
  }

  private _pickFileType(capability: ContentPackCapability, available: string[]): string | undefined {
    // No declared types: omit file_type and let the API pick its default.
    if (!available.length) return undefined;
    const byLower = new Map(available.map((type) => [type.toLowerCase(), type]));
    const preferred = PREFERRED_FILE_TYPES[capability] || [];
    const match = preferred.find((type) => byLower.has(type));
    if (match) return byLower.get(match);
    // Types exist but none can be imported: fail before spending a Download quota call.
    throw new Error(`Vecteezy resource has no importable file type (${available.join(', ')})`);
  }

  private _mapperFor(capability: ContentPackCapability): (item: any) => any {
    if (capability === 'vectors') return this._mapVector;
    return this._mapPhoto;
  }

  private _preview(item: any): string {
    return item.preview_url || item.preview_2x_url || item.thumbnail_url || '';
  }

  private _thumb(item: any): string {
    return item.thumbnail_url || item.thumbnail_2x_url || this._preview(item);
  }

  private _pageUrl(item: any): string {
    if (item?.id === undefined || item?.id === null) return '';
    const segment = PAGE_SEGMENT[String(item.content_type || '').toLowerCase()] || 'photo';
    return `${PUBLIC_URL}/${segment}/${encodeURIComponent(String(item.id))}`;
  }

  private _base(item: any) {
    const dimensions = item.dimensions || {};
    const pageUrl = this._pageUrl(item);
    return {
      id: String(item.id),
      url: this._preview(item),
      thumbUrl: this._thumb(item),
      description: item.title ?? null,
      // The v1 API exposes no contributor field; Vecteezy is the credit it provides.
      author: 'Vecteezy',
      authorUrl: pageUrl,
      sourceUrl: pageUrl,
      width: Number(dimensions.width) || 0,
      height: Number(dimensions.height) || 0,
      source: 'vecteezy',
      license: 'vecteezy-byok',
    };
  }

  private _mapPhoto = (item: any): StockPhotoItem => ({
    ...this._base(item),
    color: null,
    downloadLocation: null,
  });

  private _mapVector = (item: any): StockVectorItem => this._base(item);
}

export const vecteezyContentPackModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'contentpack',
    providerId: 'vecteezy',
    version: 'v1',
    displayName: 'Vecteezy',
    status: 'active',
    credentialFields: [{ key: 'apiKey', label: 'API Key', type: 'password', required: true }],
    capabilities: ['photos', 'vectors'],
  },
  create: (ctx) => new VecteezyContentPack(ctx.credentials.apiKey, ctx.fetch),
};
