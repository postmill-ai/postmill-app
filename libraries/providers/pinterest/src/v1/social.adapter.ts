import {
  AnalyticsData,
  AuthTokenDetails,
  ChannelSetupDescriptor,
  ClientInformation,
  DeletePostDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { makeId, makeOauthState } from '@postmill-ai/provider-kernel';
import { PinterestSettingsDto } from '@postmill-ai/provider-kernel';
import { safeFetch } from '@postmill-ai/provider-kernel';
import { timer } from '@postmill-ai/helpers/utils/timer';
import {
  BadBody,
  SocialAbstract,
  ValidityMedia,
} from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { Tool } from '@postmill-ai/provider-kernel';
import { Rules } from '@postmill-ai/provider-kernel';
import { hasExtension } from '@postmill-ai/helpers/utils/has.extension';
import { runSocialDelete } from '@postmill-ai/provider-kernel';

import { metadata as providerMetadata } from './metadata';

// Hard stop for selector pagination: a provider that keeps issuing fresh
// cursors must not hold the request open forever.
const MAX_SELECTOR_PAGES = 100;

@Rules(
  'Pinterest requires at least one media, if posting a video, you must have two attachment, one for video, one for the cover picture, When posting a video, there can be only one, if posting images, there can be maximum 5'
)
export class PinterestProvider
  extends SocialAbstract
  implements SocialProvider
{
  identifier = 'pinterest';
  name = 'Pinterest';
  isBetweenSteps = false;
  scopes = [
    'boards:read',
    'boards:write',
    'pins:read',
    'pins:write',
    'user_accounts:read',
  ];
  override maxConcurrentJob = 3; // Pinterest has more lenient rate limits

  // Pinterest Trial apps may not write to production (error 29: "Apps with
  // Trial access may not create Pins in production — use API Sandbox"). The
  // sandbox has its OWN tokens (portal-generated; production OAuth tokens are
  // rejected by the sandbox and vice versa). PINTEREST_API_BASE moves the
  // DATA plane (boards/media/pins/analytics) to the sandbox for testing the
  // integration end-to-end before Standard approval; OAuth + identity stay on
  // production so connect keeps working either way.
  private get apiBase() {
    return process.env.PINTEREST_API_BASE || 'https://api.pinterest.com';
  }

  private accountName(businessName: string | undefined, username: string) {
    return businessName?.trim() || username;
  }

  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'oauth2',
    credentialFields: [
      {
        key: 'clientId',
        label: 'App ID',
        placeholder: 'e.g. 1234567890123…',
        help: 'Pinterest Developers → your app → Manage → App ID',
      },
      {
        key: 'clientSecret',
        label: 'App secret key',
        secret: true,
        help: 'Pinterest Developers → your app → Manage → App secret key',
      },
    ],
    portalUrl: 'https://developers.pinterest.com/apps',
    portalLabel: 'Pinterest Developers',
    callbackInstructions:
      'In the Pinterest Developers app dashboard, open your app’s settings and add this URL to the allowed OAuth redirect URIs.',
    setupSteps: [
      'Open Pinterest Developers and create an app (or pick an existing one) — a Pinterest business account is required.',
      'In your app’s settings, add the redirect URL shown below to the allowed OAuth redirect URIs.',
      'Copy the App ID and App secret key from the app’s Manage screen into the fields below.',
      'Save, then connect — Pinterest will ask you to authorize the requested scopes.',
    ],
  };

  maxLength() {
    return 500;
  }

  dto = PinterestSettingsDto;

  override async checkValidity(
    [firstItem]: Array<ValidityMedia[]>
  ): Promise<string | true> {
    const isMp4 = firstItem?.find((item) => hasExtension(item?.path, 'mp4'));
    const isPicture = firstItem?.find(
      (item) => !hasExtension(item?.path, 'mp4')
    );
    if ((firstItem?.length ?? 0) === 0) {
      return 'Requires at least one media';
    }
    if ((firstItem?.length ?? 0) > 5) {
      return 'You can only have up to 5 media items';
    }
    if (isMp4 && (firstItem?.length ?? 0) > 2) {
      return 'If posting a video you can only have two media items';
    }
    // A video needs exactly one cover image next to it — this also rejects two
    // videos, which previously passed and silently dropped the second one.
    if (isMp4 && ((firstItem?.length ?? 0) !== 2 || !isPicture)) {
      return 'If posting a video you have to also include a cover image as second media';
    }

    if (
      (firstItem?.length ?? 0) > 1 &&
      firstItem?.every((p) => !hasExtension(p?.path, 'mp4'))
    ) {
      const loadAll = await Promise.all(
        firstItem?.map((p) => this.getImageDimensions(p?.path)) ?? []
      );
      const checkAllTheSameWidthHeight = loadAll?.every((p, i, arr) => {
        return p?.width === arr?.[0]?.width && p?.height === arr?.[0]?.height;
      });
      if (!checkAllTheSameWidthHeight) {
        return 'Requires all images to have the same width and height';
      }
    }
    return true;
  }

  editor = 'normal' as const;

  public override handleErrors(body: string):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry';
        value: string;
      }
    | undefined {
    if (body.indexOf('constraint: maxItems=5') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'You can upload a maximum of 5 images per post on Pinterest.',
      };
    }
    if (body.indexOf('Unable to reach the URL') > -1) {
      return {
        type: 'retry' as const,
        value: 'Pinterest was unable to reach the URL provided. Please check the link and try again.',
      }
    }
    if (body.indexOf(`does not match '^\\\\\\\\\\\\\\\\d+$'`) > -1) {
      return {
        type: 'bad-body' as const,
        value: 'The board ID must be a numeric string. Please check the board ID format.',
      }
    }
    if (body.indexOf('Board not found') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'The specified board was not found. Please check the board ID.',
      }
    }
    if (body.indexOf('cover_image_url or cover_image_content_type') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'When uploading a video, you must add also an image to be used as a cover image.',
      };
    }

    return undefined;
  }

  async refreshToken(refreshToken: string, clientInformation?: ClientInformation): Promise<AuthTokenDetails> {
    const { access_token, expires_in } = await (
      await this.fetch('https://api.pinterest.com/v5/oauth/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(
            `${clientInformation?.client_id || ''}:${clientInformation?.client_secret || ''}`
          ).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          scope: this.scopes.join(','),
          redirect_uri: `${process.env.FRONTEND_URL}/integrations/social/pinterest`,
        }),
      })
    ).json();

    const { id, profile_image, username, business_name } = await (
      // Identity lookups always stay on production: OAuth issues production
      // tokens, and the sandbox rejects them. PINTEREST_API_BASE moves only
      // the data plane (boards/media/pins/analytics).
      await this.fetch('https://api.pinterest.com/v5/user_account', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${access_token}`,
        },
      })
    ).json();

    return {
      id: id,
      name: this.accountName(business_name, username),
      accessToken: access_token,
      refreshToken: refreshToken,
      expiresIn: expires_in,
      picture: profile_image || '',
      username,
    };
  }

  async generateAuthUrl(clientInformation?: ClientInformation) {
    const state = makeOauthState();
    return {
      url: `https://www.pinterest.com/oauth/?client_id=${
        clientInformation?.client_id || ''
      }&redirect_uri=${encodeURIComponent(
        `${process.env.FRONTEND_URL}/integrations/social/pinterest`
      )}&response_type=code&scope=${encodeURIComponent(
        'boards:read,boards:write,pins:read,pins:write,user_accounts:read'
      )}&state=${state}`,
      codeVerifier: makeId(10),
      state,
    };
  }

  async authenticate(
    params: {
      code: string;
      codeVerifier: string;
      refresh: string;
    },
    clientInformation?: ClientInformation
  ) {
    const { access_token, refresh_token, expires_in, scope } = await (
      await this.fetch('https://api.pinterest.com/v5/oauth/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(
            `${clientInformation?.client_id || ''}:${clientInformation?.client_secret || ''}`
          ).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: params.code,
          redirect_uri: `${process.env.FRONTEND_URL}/integrations/social/pinterest`,
        }),
      })
    ).json();

    this.checkScopes(this.scopes, scope);

    const { id, profile_image, username, business_name } = await (
      // Identity on production — see refreshToken above.
      await this.fetch('https://api.pinterest.com/v5/user_account', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${access_token}`,
        },
      })
    ).json();

    return {
      id: id,
      name: this.accountName(business_name, username),
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresIn: expires_in,
      picture: profile_image,
      username,
    };
  }

  @Tool({ description: 'List of boards', dataSchema: [] })
  async boards(accessToken: string) {
    // Pinterest returns one page per request and a bookmark for the next one.
    // Follow the bookmark until it is exhausted so every board is selectable.
    const boards: any[] = [];
    const seenBookmarks = new Set<string>();
    const seenBoardIds = new Set<string>();
    let bookmark: string | undefined;
    let pages = 0;

    do {
      const params = new URLSearchParams({ page_size: '250' });
      if (bookmark) params.set('bookmark', bookmark);

      const { items, bookmark: nextBookmark } = await (
        await this.fetch(`${this.apiBase}/v5/boards?${params.toString()}`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        })
      ).json();

      for (const item of items || []) {
        if (!item?.id || seenBoardIds.has(item.id)) continue;
        seenBoardIds.add(item.id);
        boards.push(item);
      }
      if (++pages >= MAX_SELECTOR_PAGES) break;
      if (
        !nextBookmark ||
        nextBookmark === bookmark ||
        seenBookmarks.has(nextBookmark)
      ) {
        break;
      }
      seenBookmarks.add(nextBookmark);
      bookmark = nextBookmark;
    } while (bookmark);

    return boards.map((item: any) => ({
      name: item.name,
      id: item.id,
    }));
  }

  // Buffer a fetch Response body into a Blob with a hard byte cap, aborting the
  // read the moment the running total passes the cap. Unlike `response.blob()`,
  // a chunked / no-content-length body can't materialize unbounded in the heap.
  private async readBoundedBlob(
    response: Response,
    maxBytes = 512 * 1024 * 1024
  ): Promise<Blob> {
    const body = response.body;
    if (!body) {
      // No stream to bound — fall back, but still enforce the cap after the fact.
      const blob = await response.blob();
      if (blob.size > maxBytes) {
        throw new BadBody(
          'pinterest',
          JSON.stringify({}),
          {} as any,
          `Media exceeds the ${Math.round(maxBytes / (1024 * 1024))}MB upload cap`
        );
      }
      return blob;
    }
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw new BadBody(
              'pinterest',
              JSON.stringify({}),
              {} as any,
              `Media exceeds the ${Math.round(
                maxBytes / (1024 * 1024)
              )}MB upload cap`
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const type = response.headers.get('content-type') || 'application/octet-stream';
    return new Blob(chunks as BlobPart[], { type });
  }

  async deletePost(
    _id: string,
    accessToken: string,
    postDetails: DeletePostDetails
  ) {
    return runSocialDelete(() =>
      this.fetch(
        `${this.apiBase}/v5/pins/${encodeURIComponent(postDetails.releaseId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        },
        this.identifier
      )
    );
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<PinterestSettingsDto>[]
  ): Promise<PostResponse[]> {
    let mediaId = '';
    const findMp4 = postDetails?.[0]?.media?.find((p) =>
      hasExtension(p.path, 'mp4')
    );
    const picture = postDetails?.[0]?.media?.find(
      (p) => !hasExtension(p.path, 'mp4')
    );

    if (findMp4) {
      const { upload_url, media_id, upload_parameters } = await (
        await this.fetch(`${this.apiBase}/v5/media`, {
          method: 'POST',
          body: JSON.stringify({
            media_type: 'video',
          }),
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
        })
      ).json();

      // Download the source media through safeFetch (SSRF-validated). safeFetch
      // returns non-2xx responses without throwing, so guard `ok` before reading
      // (otherwise a 404/403 body would be uploaded as the "video").
      // Download the MP4 itself — never media[0], which is the cover image when
      // the cover is attached first (KAN-1225).
      const mediaResponse = await safeFetch(findMp4.path!);
      if (!mediaResponse.ok) {
        throw new BadBody(
          'pinterest',
          JSON.stringify({}),
          {} as any,
          `Failed to download media for upload (status ${mediaResponse.status})`
        );
      }
      // Read the download with a hard byte cap so a hostile/oversized upstream
      // (chunked, no content-length) can't blow the heap — abort the stream the
      // moment it passes the cap rather than buffering the whole video first.
      const fileBlob = await this.readBoundedBlob(mediaResponse);

      // Use the web FormData/Blob so undici streams the file bytes from the Blob
      // rather than materializing a second full multipart copy (form-data's
      // getBuffer would). Presigned fields first, `file` last (S3-style ordering).
      const formData = new FormData();
      Object.keys(upload_parameters)
        .filter((f) => f)
        .forEach((key) => formData.append(key, upload_parameters[key]));
      formData.append('file', fileBlob);

      // upload_url is provider-returned (a presigned storage URL) — treat it as
      // a user-influenced URL and route through safeFetch, which enforces
      // isSafePublicHttpsUrl + per-hop re-validation before uploading file bytes.
      // No manual Content-Type: fetch derives the multipart boundary from FormData.
      // safeFetch returns non-2xx WITHOUT throwing (unlike the old axios.post), so
      // guard `ok` — an expired/oversized presigned policy (S3 403/400) must fail
      // fast, not fall through into the poll loop where nothing was ever uploaded.
      const uploadRes = await safeFetch(upload_url, {
        method: 'POST',
        body: formData,
      });
      if (!uploadRes.ok) {
        throw new BadBody(
          'pinterest',
          JSON.stringify({}),
          {} as any,
          `Media upload failed (status ${uploadRes.status})`
        );
      }

      // Pinterest media statuses: registered → processing → succeeded|failed.
      // Cap both attempts and wall-clock time so a stuck or unknown status can
      // never spin forever.
      const maxAttempts = 20; // ≈10 minutes with 30s sleeps
      const maxDurationMs = 10 * 60 * 1000;
      const startedAt = Date.now();
      let statusCode: string | undefined;
      let attempts = 0;
      const nonTerminalStatuses = ['registered', 'processing'];

      do {
        const mediafile = await (
          await this.fetch(
            `${this.apiBase}/v5/media/` + media_id,
            {
              method: 'GET',
              headers: {
                Authorization: `Bearer ${accessToken}`,
              },
            },
            '',
            0,
            true
          )
        ).json();

        statusCode = mediafile.status;

        if (statusCode === 'failed') {
          throw new BadBody(
            'pinterest',
            JSON.stringify({}),
            {} as any,
            'The file is corrupted and cannot be uploaded'
          );
        }

        if (statusCode === 'succeeded') {
          break;
        }

        if (!nonTerminalStatuses.includes(statusCode)) {
          throw new BadBody(
            'pinterest',
            JSON.stringify({ status: statusCode }),
            {} as any,
            `Unexpected Pinterest media status: ${statusCode}`
          );
        }

        attempts += 1;
        if (attempts >= maxAttempts || Date.now() - startedAt >= maxDurationMs) {
          throw new BadBody(
            'pinterest',
            JSON.stringify({ status: statusCode, attempts }),
            {} as any,
            `Pinterest video processing timed out (status: ${statusCode}, attempts: ${attempts})`
          );
        }

        await timer(30000);
      } while (true);

      mediaId = media_id;
    }

    const mapImages = postDetails?.[0]?.media?.map((m) => ({
      path: m.path,
    }));

    const { id: pId } = await (
      await this.fetch(`${this.apiBase}/v5/pins`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ...(postDetails?.[0]?.settings.link
            ? { link: postDetails?.[0]?.settings.link }
            : {}),
          ...(postDetails?.[0]?.settings.title
            ? { title: postDetails?.[0]?.settings.title }
            : {}),
          description: postDetails?.[0]?.message,
          ...(postDetails?.[0]?.settings.dominant_color
            ? { dominant_color: postDetails?.[0]?.settings.dominant_color }
            : {}),
          board_id: postDetails?.[0]?.settings.board,
          media_source: mediaId
            ? {
                source_type: 'video_id',
                media_id: mediaId,
                cover_image_url: picture?.path,
              }
            : mapImages?.length === 1
            ? {
                source_type: 'image_url',
                url: mapImages?.[0]?.path,
              }
            : {
                source_type: 'multiple_image_urls',
                items: mapImages.map((m) => ({
                  url: m.path,
                })),
              },
        }),
      })
    ).json();

    return [
      {
        id: postDetails?.[0]?.id,
        postId: pId,
        releaseURL: `https://www.pinterest.com/pin/${pId}`,
        status: 'success',
      },
    ];
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const until = dayjs().format('YYYY-MM-DD');
    const since = dayjs().subtract(date, 'day').format('YYYY-MM-DD');

    const {
      all: { daily_metrics },
    } = await (
      await this.fetch(
        `${this.apiBase}/v5/user_account/analytics?start_date=${since}&end_date=${until}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
        }
      )
    ).json();

    return daily_metrics.reduce(
      (acc: any, item: any) => {
        if (typeof item.metrics.PIN_CLICK_RATE !== 'undefined') {
          acc[0].data.push({
            date: item.date,
            // Pinterest reports PIN_CLICK_RATE as a 0–1 fraction while the
            // percent metric formatters expect 0–100.
            total: Math.round(Number(item.metrics.PIN_CLICK_RATE) * 10000) / 100,
          });

          acc[1].data.push({
            date: item.date,
            total: item.metrics.IMPRESSION,
          });

          acc[2].data.push({
            date: item.date,
            total: item.metrics.PIN_CLICK,
          });

          acc[3].data.push({
            date: item.date,
            total: item.metrics.ENGAGEMENT,
          });

          acc[4].data.push({
            date: item.date,
            total: item.metrics.SAVE,
          });
        }

        return acc;
      },
      [
        { label: 'Pin click rate', data: [] as any[] },
        { label: 'Impressions', data: [] as any[] },
        { label: 'Pin Clicks', data: [] as any[] },
        { label: 'Engagement', data: [] as any[] },
        { label: 'Saves', data: [] as any[] },
      ]
    );
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');
    // Use a very long date range (2 years) to capture lifetime metrics for older posts
    const since = dayjs().subtract(2, 'year').format('YYYY-MM-DD');

    try {
      // Fetch pin analytics from Pinterest API
      const response = await this.fetch(
        `${this.apiBase}/v5/pins/${postId}/analytics?start_date=${since}&end_date=${today}&metric_types=IMPRESSION,PIN_CLICK,OUTBOUND_CLICK,SAVE`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
        }
      );

      const data = await response.json();

      if (!data || !data.all) {
        return [];
      }

      const result: AnalyticsData[] = [];
      const metrics = data.all;

      if (metrics.lifetime_metrics) {
        const lifetimeMetrics = metrics.lifetime_metrics;

        if (lifetimeMetrics.IMPRESSION !== undefined) {
          result.push({
            label: 'Impressions',
            data: [{ total: String(lifetimeMetrics.IMPRESSION), date: today }],
          });
        }

        if (lifetimeMetrics.PIN_CLICK !== undefined) {
          result.push({
            label: 'Pin Clicks',
            data: [{ total: String(lifetimeMetrics.PIN_CLICK), date: today }],
          });
        }

        if (lifetimeMetrics.OUTBOUND_CLICK !== undefined) {
          result.push({
            label: 'Outbound Clicks',
            data: [
              { total: String(lifetimeMetrics.OUTBOUND_CLICK), date: today },
            ],
          });
        }

        if (lifetimeMetrics.SAVE !== undefined) {
          result.push({
            label: 'Saves',
            data: [{ total: String(lifetimeMetrics.SAVE), date: today }],
          });
        }
      }

      return result;
    } catch (err) {
      console.error(
        'Error fetching Pinterest post analytics:',
        (err as Error)?.message || 'unknown'
      );
      return [];
    }
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new PinterestProvider();

export const pinterestSocialModule: __ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'social',
    providerId: __adapter.identifier,
    version: 'v1',
    displayName: __adapter.name,
    status: 'active',
    credentialFields: [],
    capabilities: (__CAPS as any)[__adapter.identifier] || {},
  },
  create: (ctx) => new __Bridge(__adapter, ctx),
};
