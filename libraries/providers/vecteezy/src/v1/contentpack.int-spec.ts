import { describe, it, expect } from 'vitest';
import { makeCtx, res } from '@postmill-ai/provider-kernel/testing/media-int-helpers';
import { vecteezyContentPackModule } from './contentpack.adapter';

// Recorded-fixture integration test (plan B4) — no network.
//
// Shapes below are copied from Vecteezy's published v1 OpenAPI spec
// (https://www.vecteezy.com/api-docs/api/v1/swagger.json):
//
//   GET /v1/resources?term=&content_type=&page=&per_page=
//     -> { page, last_page, per_page, total_resources, resources[], message }
//   GET /v1/resources/{id}
//     -> { id, content_type, title, file_types[], files_info[], dimensions, preview_url, … }
//   GET /v1/resources/{id}/download?file_type=
//     -> { url, inline_url, download_status_url, requires_attribution, required_attribution_url }
//
// Vecteezy is a BYOK content pack: `search(capability, …)` GETs /v1/resources with a
// Bearer key; `resolveDownload(id, capability)` discovers the resource's `file_types`
// (the download contract requires `file_type` when a resource has more than one),
// mints a licensed URL, and carries the response's attribution requirement back to the
// import so it is persisted on the saved file.
//
// UNVERIFIED vs live key: the response shapes and query names are taken from the
// published spec (v1); no live key was available to confirm the values Vecteezy
// actually returns. The API exposes no contributor/author field, so search results
// credit "Vecteezy" and link to the public resource page.
//
// Video: search results carry only still image previews (nothing playable), so the pack
// declares photos + vectors only; free stock videos (Pexels) serve that capability.

function pack(handler: Parameters<typeof makeCtx>[0]) {
  const { recs, ctx } = makeCtx(handler);
  (ctx as any).credentials = { apiKey: 'vecteezy-key' };
  return { recs, adapter: vecteezyContentPackModule.create(ctx as any) as any };
}

const SEARCH_RESPONSE = {
  page: 1,
  last_page: 3,
  per_page: 20,
  total_resources: 57,
  resources: [
    {
      id: 123456,
      content_type: 'photo',
      tags: ['ocean', 'beach'],
      title: 'Ocean sunset',
      file_types: ['jpg'],
      files_info: [{ extension: 'jpg', size: 102400 }],
      file_sizes: [{ id: 'small', width: 640, height: 360 }],
      ai_generated: false,
      dimensions: { width: 1920, height: 1080 },
      thumbnail_dimensions: { width: 320, height: 180 },
      thumbnail_url: 'https://cdn.vecteezy/thumb.jpg',
      thumbnail_2x_url: 'https://cdn.vecteezy/thumb2x.jpg',
      preview_dimensions: { width: 1280, height: 720 },
      preview_url: 'https://cdn.vecteezy/preview.jpg',
      preview_2x_url: 'https://cdn.vecteezy/preview2x.jpg',
    },
  ],
  message: null,
};

const VECTOR_RESOURCE = {
  id: 987654,
  content_type: 'vector',
  tags: ['nature'],
  title: 'Mountain badge',
  file_types: ['eps', 'svg', 'png'],
  files_info: [
    { extension: 'eps', size: 2048 },
    { extension: 'svg', size: 1024 },
    { extension: 'png', size: 512 },
  ],
  dimensions: { width: 1000, height: 800 },
  thumbnail_url: 'https://cdn.vecteezy/vector-thumb.png',
  preview_url: 'https://cdn.vecteezy/vector-preview.png',
};

const DOWNLOAD_RESPONSE = {
  url: 'https://cdn.vecteezy/full.jpg',
  inline_url: 'https://cdn.vecteezy/inline.jpg',
  download_status_url: null,
  requires_attribution: true,
  required_attribution_url: 'https://www.vecteezy.com/photo/123456?utm_source=api',
};

describe('vecteezy content pack adapter', () => {
  it('searches photos at /v1/resources with the Bearer header and parses resources/total_resources', async () => {
    const { recs, adapter } = pack(() => res(SEARCH_RESPONSE));

    const out = await adapter.search('photos', 'cat', 1);

    const r = recs[0];
    expect(r.url).toBe(
      'https://api.vecteezy.com/v1/resources?term=cat&content_type=photo&page=1&per_page=20'
    );
    expect(r.method).toBe('GET');
    expect(r.headers['Authorization']).toBe('Bearer vecteezy-key');
    expect(r.headers['Accept']).toBe('application/json');
    expect(out.source).toBe('vecteezy');
    expect(out.configured).toBe(true);
    expect(out.page).toBe(1);
    expect(out.totalPages).toBe(3);
    expect(out.results[0]).toMatchObject({
      id: '123456',
      url: 'https://cdn.vecteezy/preview.jpg',
      thumbUrl: 'https://cdn.vecteezy/thumb.jpg',
      description: 'Ocean sunset',
      author: 'Vecteezy',
      authorUrl: 'https://www.vecteezy.com/photo/123456',
      sourceUrl: 'https://www.vecteezy.com/photo/123456',
      width: 1920,
      height: 1080,
      source: 'vecteezy',
      license: 'vecteezy-byok',
    });
  });

  it('routes vectors to content_type=vector and merges filters into the query', async () => {
    const { recs, adapter } = pack(() => res({ page: 1, last_page: 1, per_page: 20, total_resources: 1, resources: [VECTOR_RESOURCE] }));

    await adapter.search('vectors', 'arrow', 2, { orientation: 'horizontal' });
    expect(recs[0].url).toBe(
      'https://api.vecteezy.com/v1/resources?term=arrow&content_type=vector&page=2&per_page=20&orientation=horizontal'
    );
  });

  it('mints a vector download with the discovered file_type and returns attribution', async () => {
    const { recs, adapter } = pack((url) =>
      res(url.includes('/download') ? DOWNLOAD_RESPONSE : VECTOR_RESOURCE)
    );

    const download = await adapter.resolveDownload('987654', 'vectors');

    expect(recs[0].url).toBe('https://api.vecteezy.com/v1/resources/987654');
    expect(recs[0].headers['Authorization']).toBe('Bearer vecteezy-key');
    expect(recs[1].url).toBe(
      'https://api.vecteezy.com/v1/resources/987654/download?file_type=svg'
    );
    expect(recs[1].headers['Authorization']).toBe('Bearer vecteezy-key');
    expect(download).toEqual({
      url: 'https://cdn.vecteezy/full.jpg',
      attribution: {
        provider: 'Vecteezy',
        requiresAttribution: true,
        attributionUrl: 'https://www.vecteezy.com/photo/123456?utm_source=api',
      },
    });
  });

  it('maps a 429 to the daily-cap error', async () => {
    const { adapter } = pack(() => res({}, false, 429));
    await expect(adapter.search('photos', 'cat', 1)).rejects.toThrow(/Vecteezy rate limit/);
  });
});
