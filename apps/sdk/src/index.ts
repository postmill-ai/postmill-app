import type {
  ChangePostStatusDto,
  CreatePostDto,
  GetNotificationsDto,
  GetPostsDto,
  PostListResponse,
  TriggerIntegrationToolDto,
  UpdateReleaseIdDto,
  UploadDto,
  VideoDto,
  VideoFunctionDto,
  VideoJobResponse,
} from './types';
export type { PostListResponse, VideoJobResponse } from './types';

function toQueryString(obj: Record<string, unknown>): string {
  const params = new URLSearchParams();
  Object.entries(obj).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      params.append(key, String(value));
    }
  });
  return params.toString();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractErrorDetail(body: unknown): string | undefined {
  if (typeof body === 'string') {
    return body.trim() || undefined;
  }
  if (!body || typeof body !== 'object') {
    return undefined;
  }

  const record = body as Record<string, unknown>;
  for (const key of ['msg', 'message', 'error']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((entry) => typeof entry === 'string')
    ) {
      return (value as string[]).join('; ');
    }
  }
  return undefined;
}

async function readResponseBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Thrown when the Postmill API responds with a non-2xx status.
 *
 * The parsed response body is preserved on `body` so callers can inspect the
 * API's error envelope (`{ msg }`, `{ message }`, ...) without re-reading the
 * response.
 */
export class PostmillApiError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly body: unknown;

  constructor(
    response: { status: number; statusText?: string; url: string },
    body: unknown
  ) {
    const statusText = response.statusText || '';
    const statusLabel = `HTTP ${response.status}${statusText ? ` ${statusText}` : ''}`;
    const detail = extractErrorDetail(body);
    super(
      detail
        ? `Postmill API request failed (${statusLabel}): ${detail}`
        : `Postmill API request failed (${statusLabel})`
    );
    this.name = 'PostmillApiError';
    this.status = response.status;
    this.statusText = statusText;
    this.url = response.url;
    this.body = body;
  }
}

export default class Postmill {
  constructor(
    private _apiKey: string,
    private _path = 'https://api.postmill.ai'
  ) {}

  private async _request(
    method: string,
    path: string,
    options: { body?: unknown; query?: Record<string, unknown>; form?: FormData } = {}
  ): Promise<unknown> {
    const queryString = options.query ? `?${toQueryString(options.query)}` : '';
    const url = `${this._path}/public/v1${path}${queryString}`;

    const init: RequestInit = {
      method,
      headers: {
        Authorization: this._apiKey,
      } as Record<string, string>,
    };

    if (options.form) {
      init.body = options.form;
      // FormData sets its own Content-Type with boundary.
    } else if (options.body) {
      (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }

    const res = await fetch(url, init);
    const body = await readResponseBody(res);
    if (!res.ok) {
      throw new PostmillApiError(
        { status: res.status, statusText: res.statusText, url },
        body
      );
    }
    return body;
  }

  async post(posts: CreatePostDto): Promise<unknown> {
    return this._request('POST', '/posts', { body: posts });
  }

  async postList(filters: GetPostsDto): Promise<PostListResponse> {
    return this._request('GET', '/posts', { query: { ...filters } }) as Promise<PostListResponse>;
  }

  async upload(file: BlobPart | Buffer, extension: string): Promise<unknown> {
    const formData = new FormData();
    const type =
      extension === 'png'
        ? 'image/png'
        : extension === 'jpg' || extension === 'jpeg'
        ? 'image/jpeg'
        : extension === 'gif'
        ? 'image/gif'
        : 'image/jpeg';

    // Node Buffer → browser Blob; cast through unknown because Node's Buffer
    // generic uses ArrayBufferLike while DOM types expect ArrayBuffer.
    const blob = new Blob([file as unknown as BlobPart], { type });
    formData.append('file', blob, extension);

    return this._request('POST', '/upload', { form: formData });
  }

  async uploadFromUrl(url: string): Promise<unknown> {
    return this._request('POST', '/upload-from-url', { body: { url } });
  }

  async findSlot(integrationId?: string): Promise<unknown> {
    return this._request('GET', `/find-slot/${integrationId ?? ''}`);
  }

  async deletePostGroup(group: string): Promise<unknown> {
    return this._request('DELETE', `/posts/group/${group}`);
  }

  async isConnected(): Promise<{ connected: boolean }> {
    return this._request('GET', '/is-connected') as Promise<{
      connected: boolean;
    }>;
  }

  async integrations(): Promise<unknown> {
    return this._request('GET', '/integrations');
  }

  async connectChannel(
    integration: string,
    opts?: { refresh?: string; version?: string }
  ): Promise<unknown> {
    // The v1 route requires an explicit provider version: a bare, unversioned
    // id 404s. Address the provider as "providerId@version" in the path or
    // pass `opts.version`.
    if (!integration.includes('@') && !opts?.version) {
      throw new Error(
        'connectChannel requires an explicit provider version — pass the integration as "providerId@version" (e.g. "x@v1") or set opts.version'
      );
    }
    const query = opts && Object.keys(opts).length > 0 ? { ...opts } : undefined;
    return this._request('GET', `/social/${integration}`, { query });
  }

  async notifications(page?: number): Promise<unknown> {
    return this._request('GET', '/notifications', { query: page !== undefined ? { page } : {} });
  }

  async generateVideo(body: VideoDto): Promise<VideoJobResponse> {
    return this._request('POST', '/generate-video', { body }) as Promise<VideoJobResponse>;
  }

  async getVideoJob(id: string): Promise<VideoJobResponse> {
    return this._request('GET', `/generate-video/${id}`) as Promise<VideoJobResponse>;
  }

  async loadVoices(identifier: string): Promise<unknown> {
    return this._request('POST', '/video/function', {
      body: { identifier, functionName: 'loadVoices' } as VideoFunctionDto,
    });
  }

  async deleteChannel(id: string): Promise<unknown> {
    return this._request('DELETE', `/integrations/${id}`);
  }

  async integrationSettings(id: string): Promise<unknown> {
    return this._request('GET', `/integration-settings/${id}`);
  }

  async postMissingContent(id: string): Promise<unknown> {
    return this._request('GET', `/posts/${id}/missing`);
  }

  async changePostStatus(id: string, status: ChangePostStatusDto): Promise<unknown> {
    return this._request('PUT', `/posts/${id}/status`, { body: status });
  }

  async updateReleaseId(id: string, releaseId: UpdateReleaseIdDto): Promise<unknown> {
    return this._request('PUT', `/posts/${id}/release-id`, { body: releaseId });
  }

  async analyticsOverview(query: {
    from: string;
    to: string;
    integrations?: string[];
    compare?: boolean;
  }): Promise<unknown> {
    return this._request('GET', '/analytics/overview', {
      query: {
        from: query.from,
        to: query.to,
        integrations: query.integrations?.join(','),
        compare: query.compare,
      },
    });
  }

  async campaignAnalytics(
    id: string,
    query?: { from?: string; to?: string }
  ): Promise<unknown> {
    return this._request('GET', `/analytics/campaign/${id}`, { query: { ...query } });
  }

  async anomalies(query?: { limit?: number; includeDismissed?: boolean }): Promise<unknown> {
    return this._request('GET', '/analytics/anomalies', { query: { ...query } });
  }

  async triggerIntegrationTool(
    id: string,
    body: TriggerIntegrationToolDto
  ): Promise<unknown> {
    return this._request('POST', `/integration-trigger/${id}`, { body });
  }

  async generateVideoAndWait(
    body: VideoDto,
    { pollIntervalMs = 3000, timeoutMs = 300000 }: { pollIntervalMs?: number; timeoutMs?: number } = {}
  ): Promise<VideoJobResponse> {
    const started = await this.generateVideo(body);
    // Terminal right away, or a synchronous completion (`id: null`) with no
    // job row to poll — `artifactUrl` is already set.
    if (started.status !== 'pending' || !started.id) {
      return started;
    }

    const jobId = started.id;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const job = await this.getVideoJob(jobId);
      // 'completed' and 'failed' are both terminal.
      if (job.status !== 'pending') {
        return job;
      }
      await delay(pollIntervalMs);
    }

    return {
      ...started,
      status: 'failed',
      error: 'Polling timed out waiting for video generation to complete',
    };
  }

  deletePost(id: string): Promise<Response> {
    return fetch(`${this._path}/public/v1/posts/${id}`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Authorization: this._apiKey,
      },
    });
  }
}
