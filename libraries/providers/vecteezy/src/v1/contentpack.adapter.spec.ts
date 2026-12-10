import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ContentPackDailyCapError } from '@postmill-ai/provider-kernel';
import { VecteezyContentPack, vecteezyContentPackModule } from './contentpack.adapter';

const mockFetch = vi.fn();

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

// Fixtures copied from the published Vecteezy v1 OpenAPI spec
// (https://www.vecteezy.com/api-docs/api/v1/swagger.json):
//   GET /v1/resources -> { page, last_page, per_page, total_resources, resources[] }
//   GET /v1/resources/{id} -> { id, content_type, title, file_types[], dimensions, ... }
//   GET /v1/resources/{id}/download?file_type= -> { url, requires_attribution, required_attribution_url }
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
      thumbnail_url: 'https://example.com/thumb.jpg',
      thumbnail_2x_url: 'https://example.com/thumb2x.jpg',
      preview_dimensions: { width: 1280, height: 720 },
      preview_url: 'https://example.com/preview.jpg',
      preview_2x_url: 'https://example.com/preview2x.jpg',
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
  thumbnail_url: 'https://example.com/vector-thumb.png',
  preview_url: 'https://example.com/vector-preview.png',
};

const DOWNLOAD_RESPONSE = {
  url: 'https://example.com/download/123456.jpg',
  inline_url: 'https://example.com/inline/123456.jpg',
  download_status_url: null,
  requires_attribution: true,
  required_attribution_url: 'https://www.vecteezy.com/photo/123456?utm_source=api',
};

beforeEach(() => {
  mockFetch.mockReset();
});

describe('VecteezyContentPack', () => {
  const pack = new VecteezyContentPack('vz-key', (url: string | URL | Request, init?: RequestInit) =>
    mockFetch(url, init)
  );

  it('searches the resources endpoint with a Bearer key and maps the published response shape', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(SEARCH_RESPONSE));

    const res = await pack.search('photos', 'sunset', 1);
    const [url, init] = mockFetch.mock.calls[0];

    expect(url).toBe(
      'https://api.vecteezy.com/v1/resources?term=sunset&content_type=photo&page=1&per_page=20'
    );
    expect((init.headers as any).Authorization).toBe('Bearer vz-key');
    expect(res.source).toBe('vecteezy');
    expect(res.totalPages).toBe(3);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toMatchObject({
      id: '123456',
      url: 'https://example.com/preview.jpg',
      thumbUrl: 'https://example.com/thumb.jpg',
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

  it('maps vectors from their dimensions object and links to the vector page', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ page: 1, last_page: 1, per_page: 20, total_resources: 1, resources: [VECTOR_RESOURCE] })
    );

    const res = await pack.search('vectors', 'mountain', 1);
    const [url] = mockFetch.mock.calls[0];

    expect(url).toContain('content_type=vector');
    expect(res.results[0]).toMatchObject({
      id: '987654',
      description: 'Mountain badge',
      authorUrl: 'https://www.vecteezy.com/vector-art/987654',
      sourceUrl: 'https://www.vecteezy.com/vector-art/987654',
      width: 1000,
      height: 800,
    });
  });

  it('falls back to total_resources/per_page when last_page is absent', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        page: 2,
        per_page: 20,
        total_resources: 57,
        resources: [SEARCH_RESPONSE.resources[0]],
      })
    );

    const res = await pack.search('photos', 'sunset', 2);
    expect(res.page).toBe(2);
    expect(res.totalPages).toBe(3);
  });

  it('does not declare the videos capability (search results carry only still previews)', () => {
    expect(pack.capabilities).not.toContain('videos');
    expect(vecteezyContentPackModule.manifest.capabilities).not.toContain('videos');
  });

  it('rejects capabilities the pack does not serve', async () => {
    await expect(pack.search('videos', 'intro', 1)).rejects.toThrow(/does not support/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('maps a 429 to ContentPackDailyCapError', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({}, 429));
    await expect(pack.search('photos', 'x', 1)).rejects.toBeInstanceOf(ContentPackDailyCapError);
  });

  it('discovers file_types, sends file_type, and returns download attribution', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(VECTOR_RESOURCE))
      .mockResolvedValueOnce(jsonResponse(DOWNLOAD_RESPONSE));

    const download = await pack.resolveDownload('987654', 'vectors');
    const [metadataUrl] = mockFetch.mock.calls[0];
    const [downloadUrl] = mockFetch.mock.calls[1];

    expect(metadataUrl).toBe('https://api.vecteezy.com/v1/resources/987654');
    // Vectors prefer SVG; the import pipeline rasterizes it rather than storing raw SVG.
    expect(downloadUrl).toBe(
      'https://api.vecteezy.com/v1/resources/987654/download?file_type=svg'
    );
    expect(download.url).toBe('https://example.com/download/123456.jpg');
    expect(download.attribution).toEqual({
      provider: 'Vecteezy',
      requiresAttribution: true,
      attributionUrl: 'https://www.vecteezy.com/photo/123456?utm_source=api',
    });
  });

  it('falls back to an importable vector type when SVG is unavailable', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ id: 1, file_types: ['eps', 'png'] }))
      .mockResolvedValueOnce(jsonResponse(DOWNLOAD_RESPONSE));

    await pack.resolveDownload('1', 'vectors');
    const [downloadUrl] = mockFetch.mock.calls[1];
    expect(downloadUrl).toBe('https://api.vecteezy.com/v1/resources/1/download?file_type=png');
  });

  it('rejects a resource with no importable file type before calling /download', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 1, file_types: ['ai', 'eps'] }));

    await expect(pack.resolveDownload('1', 'vectors')).rejects.toThrow(
      'Vecteezy resource has no importable file type (ai, eps)'
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('maps a 402 on /download to ContentPackDailyCapError', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ id: 1, file_types: ['jpg'] }))
      .mockResolvedValueOnce(jsonResponse({}, 402));

    await expect(pack.resolveDownload('1', 'photos')).rejects.toBeInstanceOf(
      ContentPackDailyCapError
    );
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('maps a 402 on the resource lookup to ContentPackDailyCapError', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({}, 402));

    await expect(pack.resolveDownload('1', 'photos')).rejects.toBeInstanceOf(
      ContentPackDailyCapError
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('omits attribution when the download does not require it', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ id: 1, file_types: ['jpg'] }))
      .mockResolvedValueOnce(jsonResponse({ ...DOWNLOAD_RESPONSE, requires_attribution: false }));

    const download = await pack.resolveDownload('1', 'photos');
    expect(download.url).toBe('https://example.com/download/123456.jpg');
    expect(download.attribution).toBeUndefined();
  });

  it('percent-encodes a traversal id instead of path-traversing either request', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ id: 1, file_types: ['jpg'] }))
      .mockResolvedValueOnce(jsonResponse(DOWNLOAD_RESPONSE));

    await pack.resolveDownload('../../admin', 'photos');
    for (const [url] of mockFetch.mock.calls) {
      expect(url).toBe(
        url.includes('/download')
          ? 'https://api.vecteezy.com/v1/resources/..%2F..%2Fadmin/download?file_type=jpg'
          : 'https://api.vecteezy.com/v1/resources/..%2F..%2Fadmin'
      );
      expect(url).not.toContain('/../');
    }
  });
});
