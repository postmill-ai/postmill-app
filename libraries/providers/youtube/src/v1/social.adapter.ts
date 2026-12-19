import {
  AnalyticsData,
  AuthTokenDetails,
  ChannelSetupDescriptor,
  ClientInformation,
  DeletePostDetails,
  PostDetails,
  PostResponse,
  SocialCommentDTO,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { makeId, makeOauthState } from '@postmill-ai/provider-kernel';
import { google, youtube_v3 } from 'googleapis';
import { OAuth2Client } from 'google-auth-library/build/src/auth/oauth2client';
import { Readable } from 'node:stream';
import {
  isRefreshTokenError,
  redactError,
  safeFetch,
  SocialCommentAmbiguousError,
  SocialRateLimitError,
  YoutubeSettingsDto,
  runSocialDelete,
} from '@postmill-ai/provider-kernel';
import {
  BadBody,
  RefreshToken,
  SocialAbstract,
  ValidityMedia,
} from '@postmill-ai/provider-kernel';
import * as process from 'node:process';
import dayjs from 'dayjs';
import type { GaxiosOptions, GaxiosResponse } from 'gaxios';
import Schema$Video = youtube_v3.Schema$Video;
import { Rules } from '@postmill-ai/provider-kernel';
import { Integration } from '@prisma/client';
import { Logger } from '@nestjs/common';
import { hasExtension } from '@postmill-ai/helpers/utils/has.extension';

import { metadata as providerMetadata } from './metadata';

// gaxios does not export `FetchImplementation` from its package root and the
// deep `gaxios/build/src/common` path no longer exists in gaxios 7.x, so derive
// the type from the publicly exported `GaxiosOptions`.
type FetchImplementation = NonNullable<GaxiosOptions['fetchImplementation']>;

// Hard stop for selector pagination: a provider that keeps issuing fresh
// cursors must not hold the request open forever.
const MAX_SELECTOR_PAGES = 100;

// A commentThreads.insert or comments.insert call that may have reached
// YouTube but whose result was lost cannot safely be retried automatically (or
// by an immediate manual retry): a second insert would publish a duplicate
// public comment.
const YOUTUBE_COMMENT_AMBIGUOUS_MESSAGE =
  'YouTube may have posted the comment, but the response could not be confirmed. Check YouTube before retrying to avoid posting a duplicate.';

// Google API client errors carry the upstream HTTP status on response.status
// (or occasionally as a numeric status/code). A 4xx response means YouTube
// rejected the write, so nothing was created; anything else (a timeout or
// connection error without a response, or a 5xx after the request was sent)
// leaves the write outcome ambiguous.
function youtubeErrorStatus(err: unknown): number | undefined {
  const candidate =
    (err as any)?.response?.status ?? (err as any)?.status ?? (err as any)?.code;
  if (typeof candidate === 'number' && Number.isFinite(candidate)) {
    return candidate;
  }
  if (typeof candidate === 'string' && /^\d{3}$/.test(candidate)) {
    return Number(candidate);
  }
  return undefined;
}

// A definite 4xx rejection means YouTube refused the insert before writing,
// so it is safe to surface a typed pre-write outcome instead of the raw SDK
// error (which carries upstream request/response metadata and would otherwise
// fall through the global filter as an unhandled 500/Sentry event).
function youtubeErrorBody(err: unknown): string {
  const data = (err as any)?.response?.data;
  let serialized = '';
  if (typeof data === 'string') {
    serialized = data;
  } else if (data !== undefined) {
    try {
      serialized = JSON.stringify(data);
    } catch {
      serialized = '';
    }
  }
  return `${serialized}\n${(err as Error)?.message || ''}`;
}

function youtubeCommentRejectedMessage(status: number): string {
  if (status === 404) {
    return 'The YouTube video or channel could not be found.';
  }
  if (status === 429) {
    return 'YouTube is rate-limiting comment requests. Wait a moment, then try again.';
  }
  return 'YouTube rejected the comment. Check the comment content and the channel permissions, then try again.';
}

// Credential isolation (KAN-1082): google-auth-library's OAuth2Client keeps the
// active credentials on the client INSTANCE, and googleapis reads them from that
// same instance when it authorizes a request. A module-level (or otherwise
// shared) client therefore lets one channel's `setCredentials` overwrite
// another's while its request is still in flight — e.g. channel A sets token A,
// awaits its media download, channel B replaces the token with B, and A's
// videos.insert then uploads through B's account. Every entry point below builds
// a request-scoped client bound to the access token (and per-org OAuth app
// credentials, when supplied) of the channel that initiated the request. Never
// cache or share an OAuth2Client across calls.
const oauthClient = (
  fetchImplementation: FetchImplementation,
  clientId?: string,
  clientSecret?: string
) =>
  new google.auth.OAuth2({
    clientId: clientId || '',
    clientSecret: clientSecret || '',
    redirectUri: `${process.env.FRONTEND_URL}/integrations/social/youtube`,
    transporterOptions: { fetchImplementation },
  });

const youtubeFor = (auth: OAuth2Client) =>
  google.youtube({
    version: 'v3',
    auth,
  });

const youtubeAnalyticsFor = (auth: OAuth2Client) =>
  google.youtubeAnalytics({
    version: 'v2',
    auth,
  });

const oauth2For = (auth: OAuth2Client) =>
  google.oauth2({
    version: 'v2',
    auth,
  });

@Rules('YouTube must have on video attachment, it cannot be empty')
export class YoutubeProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 200; // YouTube has strict upload quotas
  identifier = 'youtube';
  name = 'YouTube';
  isBetweenSteps = true;
  dto = YoutubeSettingsDto;
  scopes = [
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/youtube',
    'https://www.googleapis.com/auth/youtube.force-ssl',
    'https://www.googleapis.com/auth/youtube.readonly',
    'https://www.googleapis.com/auth/youtube.upload',
    'https://www.googleapis.com/auth/youtubepartner',
    'https://www.googleapis.com/auth/yt-analytics.readonly',
  ];

  // Beginner-friendly setup metadata for the per-tenant "Add channel" form.
  // The default callback URL is computed by the catalog
  // (IntegrationManager.getSocialProviderCatalog) — do NOT hardcode it here.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'oauth2',
    credentialFields: [
      {
        key: 'clientId',
        label: 'Client ID',
        placeholder: 'e.g. 1234567890-abcd1234.apps.googleusercontent.com',
        help: 'Google Cloud Console → APIs & Services → Credentials → your OAuth 2.0 Client ID',
      },
      {
        key: 'clientSecret',
        label: 'Client Secret',
        secret: true,
        help: 'Google Cloud Console → APIs & Services → Credentials → your OAuth 2.0 Client ID',
      },
    ],
    portalUrl: 'https://console.cloud.google.com/apis/credentials',
    portalLabel: 'Google Cloud Console',
    callbackInstructions:
      "In Google Cloud Console → APIs & Services → Credentials: create an OAuth 2.0 Client ID of type 'Web application' and add this URL under Authorized redirect URIs.",
    setupSteps: [
      'Open the Google Cloud Console and create a project (or pick an existing one).',
      'Under APIs & Services → Library, enable the YouTube Data API v3 and the YouTube Analytics API.',
      'Configure the OAuth consent screen and add yourself as a test user.',
      "Create an OAuth 2.0 Client ID of type 'Web application' and add the redirect URL shown below to Authorized redirect URIs.",
      'Copy the Client ID and Client Secret into the fields below.',
    ],
  };

  private readonly googleFetch: FetchImplementation = (input, options: any = {}) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const body = options.body;
    return this.fetchRaw(
      url,
      {
        method: options.method,
        headers: options.headers,
        body,
        signal: options.signal,
        ...(options.timeout > 0 ? { timeoutMs: options.timeout } : {}),
        ...(body === undefined || body === null ? {} : { duplex: 'half' }),
      } as RequestInit,
      this.identifier
    );
  };

  private readonly logger = new Logger(YoutubeProvider.name);

  /**
   * Request-scoped OAuth client for one channel. See the credential-isolation
   * note above: sharing an OAuth2Client across calls lets concurrent channels
   * overwrite each other's access token.
   */
  private channelClient(
    accessToken: string,
    clientInformation?: ClientInformation
  ): OAuth2Client {
    const client = oauthClient(
      this.googleFetch,
      clientInformation?.client_id,
      clientInformation?.client_secret
    );
    client.setCredentials({ access_token: accessToken });
    return client;
  }

  editor = 'normal' as const;
  maxLength() {
    return 5000;
  }

  override async checkValidity(
    items: Array<ValidityMedia[]>
  ): Promise<string | true> {
    const [firstItems] = items ?? [];
    if (items?.[0]?.length !== 1) {
      return 'You need one media';
    }
    if (!hasExtension(firstItems?.[0]?.path, 'mp4')) {
      return 'Item must be a video';
    }
    return true;
  }

  override handleErrors(body: string):
    | {
        type: 'refresh-token' | 'bad-body';
        value: string;
      }
    | undefined {
    if (body.includes('invalidTags')) {
      return {
        type: 'bad-body',
        value:
          'The maximum allowed is 500 characters in total.',
      };
    }

    if (body.includes('invalidTitle')) {
      return {
        type: 'bad-body',
        value:
          'We have uploaded your video but we could not set the title. Title is too long.',
      };
    }

    if (body.includes('invalidDescription')) {
      return {
        type: 'bad-body',
        value:
          'Your video description is invalid, it may contain disallowed characters such as < or >.',
      };
    }

    if (body.includes('invalidCategoryId')) {
      return {
        type: 'bad-body',
        value: 'The selected video category is invalid.',
      };
    }

    if (body.includes('invalidPublishAt')) {
      return {
        type: 'bad-body',
        value: 'The scheduled publishing time is invalid.',
      };
    }

    if (body.includes('invalidRecordingDetails')) {
      return {
        type: 'bad-body',
        value: 'The recording details for the video are invalid.',
      };
    }

    if (body.includes('invalidVideoGameRating')) {
      return {
        type: 'bad-body',
        value: 'The video game rating is invalid.',
      };
    }

    if (body.includes('invalidFilename')) {
      return {
        type: 'bad-body',
        value: 'The video file name is invalid.',
      };
    }

    if (body.includes('defaultLanguageNotSet')) {
      return {
        type: 'bad-body',
        value:
          'We could not set the localized video details because no default language is set.',
      };
    }

    if (body.includes('invalidVideoMetadata')) {
      return {
        type: 'bad-body',
        value:
          'Some of the video details are invalid, please review the title, description and tags.',
      };
    }

    if (body.includes('mediaBodyRequired')) {
      return {
        type: 'bad-body',
        value:
          'The video file is missing or could not be read, please re-upload the video.',
      };
    }

    if (body.includes('imageFormatUnsupported')) {
      return {
        type: 'bad-body',
        value:
          'We have uploaded your video but the thumbnail format is not supported, please use JPEG or PNG.',
      };
    }

    if (body.includes('imageTooTall')) {
      return {
        type: 'bad-body',
        value:
          'We have uploaded your video but the thumbnail image is too tall.',
      };
    }

    if (body.includes('imageTooWide')) {
      return {
        type: 'bad-body',
        value:
          'We have uploaded your video but the thumbnail image is too wide.',
      };
    }

    if (body.includes('rateLimitExceeded')) {
      return {
        type: 'bad-body',
        value:
          'You are sending requests too quickly, please wait a little while and try again.',
      };
    }

    if (body.includes('failedPrecondition')) {
      return {
        type: 'bad-body',
        value:
          'We have uploaded your video but we could not set the thumbnail. Thumbnail size is too large.',
      };
    }

    if (body.includes('uploadLimitExceeded')) {
      return {
        type: 'bad-body',
        value:
          'You have reached your daily upload limit, please try again tomorrow.',
      };
    }

    if (body.includes('youtubeSignupRequired')) {
      return {
        type: 'bad-body',
        value:
          'You have to link your youtube account to your google account first.',
      };
    }

    if (body.includes('youtube.thumbnail')) {
      return {
        type: 'bad-body',
        value:
          'Your account is not verified, we have uploaded your video but we could not set the thumbnail. Please verify your account and try again.',
      };
    }

    if (body.includes('Unauthorized')) {
      return {
        type: 'refresh-token',
        value:
          'Token expired or invalid, please reconnect your YouTube account.',
      };
    }

    if (body.includes('UNAUTHENTICATED') || body.includes('invalid_grant')) {
      return {
        type: 'refresh-token',
        value: 'Please re-authenticate your YouTube account',
      };
    }

    return undefined;
  }

  async refreshToken(refresh_token: string, clientInformation?: ClientInformation): Promise<AuthTokenDetails> {
    const client = oauthClient(
      this.googleFetch,
      clientInformation?.client_id,
      clientInformation?.client_secret
    );
    client.setCredentials({ refresh_token });
    const { credentials } = await client.refreshAccessToken();
    if (!credentials.access_token) {
      throw new Error('Failed to refresh YouTube access token');
    }
    if (!credentials.expiry_date) {
      throw new Error('Failed to get YouTube token expiry date');
    }
    const user = oauth2For(client);
    const expiryDate = new Date(credentials.expiry_date);
    const unixTimestamp =
      Math.floor(expiryDate.getTime() / 1000) -
      Math.floor(new Date().getTime() / 1000);

    const { data } = await user.userinfo.get();

    return {
      accessToken: credentials.access_token,
      expiresIn: unixTimestamp,
      refreshToken: credentials.refresh_token ?? refresh_token,
      id: String(data.id || ''),
      name: data.name || '',
      picture: data?.picture || '',
      username: '',
    };
  }

  async generateAuthUrl(clientInformation?: ClientInformation) {
    const state = makeOauthState();
    const client = oauthClient(
      this.googleFetch,
      clientInformation?.client_id,
      clientInformation?.client_secret
    );
    return {
      url: client.generateAuthUrl({
        access_type: 'offline',
        prompt: 'consent',
        state,
        redirect_uri: `${process.env.FRONTEND_URL}/integrations/social/youtube`,
        scope: this.scopes.slice(0),
      }),
      codeVerifier: makeId(11),
      state,
    };
  }

  async authenticate(
    params: {
      code: string;
      codeVerifier: string;
      refresh?: string;
    },
    clientInformation?: ClientInformation
  ) {
    const client = oauthClient(
      this.googleFetch,
      clientInformation?.client_id,
      clientInformation?.client_secret
    );
    const { tokens } = await client.getToken(params.code);
    if (!tokens.access_token) {
      throw new Error('Failed to get YouTube access token');
    }
    if (!tokens.expiry_date) {
      throw new Error('Failed to get YouTube token expiry date');
    }
    client.setCredentials(tokens);
    const { scopes } = await client.getTokenInfo(tokens.access_token);
    this.checkScopes(this.scopes, scopes);

    const user = oauth2For(client);
    const { data } = await user.userinfo.get();

    const expiryDate = new Date(tokens.expiry_date);
    const unixTimestamp =
      Math.floor(expiryDate.getTime() / 1000) -
      Math.floor(new Date().getTime() / 1000);

    return {
      accessToken: tokens.access_token,
      expiresIn: unixTimestamp,
      refreshToken: tokens.refresh_token || '',
      id: String(data.id || ''),
      name: data.name || '',
      picture: data?.picture || '',
      username: '',
    };
  }

  async pages(accessToken: string) {
    const youtubeClient = youtubeFor(this.channelClient(accessToken));

    try {
      // channels.list defaults to five results per page and exposes a
      // nextPageToken. Follow every page so channels after the first one are
      // not hidden from the connect selector.
      const channels: youtube_v3.Schema$Channel[] = [];
      const seenPageTokens = new Set<string>();
      const seenChannelIds = new Set<string>();
      let pageToken: string | undefined;
      let pages = 0;

      do {
        const response = await youtubeClient.channels.list({
          part: ['snippet', 'contentDetails', 'statistics'],
          mine: true,
          maxResults: 50,
          ...(pageToken ? { pageToken } : {}),
        });

        for (const channel of response.data.items || []) {
          if (!channel.id || seenChannelIds.has(channel.id)) continue;
          seenChannelIds.add(channel.id);
          channels.push(channel);
        }
        if (++pages >= MAX_SELECTOR_PAGES) break;
        const nextPageToken = response.data.nextPageToken || undefined;
        if (
          !nextPageToken ||
          nextPageToken === pageToken ||
          seenPageTokens.has(nextPageToken)
        ) {
          break;
        }
        seenPageTokens.add(nextPageToken);
        pageToken = nextPageToken;
      } while (pageToken);

      return channels.map((channel) => ({
        id: channel.id!,
        name: channel.snippet?.title || 'Unnamed Channel',
        picture: {
          data: {
            url: channel.snippet?.thumbnails?.default?.url || '',
          },
        },
        username: channel.snippet?.customUrl || '',
        subscriberCount: channel.statistics?.subscriberCount || '0',
      }));
    } catch (error) {
      console.error(
        'Failed to fetch YouTube channels:',
        (error as Error)?.message || 'unknown'
      );
      return [];
    }
  }

  async fetchPageInformation(accessToken: string, data: { id: string }) {
    const youtubeClient = youtubeFor(this.channelClient(accessToken));

    try {
      const response = await youtubeClient.channels.list({
        part: ['snippet', 'contentDetails', 'statistics'],
        id: [data.id],
      });

      const channel = response.data.items?.[0];

      if (!channel) {
        throw new Error('Channel not found');
      }

      return {
        id: channel.id!,
        name: channel.snippet?.title || 'Unnamed Channel',
        access_token: accessToken,
        picture: channel.snippet?.thumbnails?.default?.url || '',
        username: channel.snippet?.customUrl || '',
      };
    } catch (error) {
      console.error(
        'Failed to fetch YouTube channel information:',
        (error as Error)?.message || 'unknown'
      );
      throw error;
    }
  }

  async reConnect(
    id: string,
    requiredId: string,
    accessToken: string
  ): Promise<Omit<AuthTokenDetails, 'refreshToken' | 'expiresIn'>> {
    const pages = await this.pages(accessToken);
    const findPage = pages.find((p) => p.id === requiredId);

    if (!findPage) {
      throw new Error('Channel not found');
    }

    const information = await this.fetchPageInformation(accessToken, {
      id: requiredId,
    });

    return {
      id: information.id,
      name: information.name,
      accessToken: information.access_token,
      picture: information.picture,
      username: information.username,
    };
  }

  async deletePost(
    _id: string,
    accessToken: string,
    postDetails: DeletePostDetails,
    _integration?: Integration,
    clientInformation?: ClientInformation
  ) {
    const youtubeClient = youtubeFor(
      this.channelClient(accessToken, clientInformation)
    );
    return runSocialDelete(() =>
      postDetails.parentReleaseId
        ? youtubeClient.comments.delete({ id: postDetails.releaseId })
        : youtubeClient.videos.delete({ id: postDetails.releaseId })
    );
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    _integration?: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    const [firstPost, ...comments] = postDetails;

    const { settings }: { settings: YoutubeSettingsDto } = firstPost;

    const mediaPath = firstPost?.media?.[0]?.path;
    const mediaResponse = await safeFetch(mediaPath, { timeoutMs: 300_000 });
    if (!mediaResponse.ok) {
      throw new Error(
        `Failed to fetch media: ${mediaResponse.status} ${mediaResponse.statusText}`
      );
    }

    // Build the client after the download wait so it is scoped to this call and
    // cannot be replaced by a concurrent channel while the upload is in flight.
    const youtubeClient = youtubeFor(
      this.channelClient(accessToken, clientInformation)
    );

    const all: GaxiosResponse<Schema$Video> = await this.runInConcurrent(
      async () =>
        youtubeClient.videos.insert(
          {
            part: ['id', 'snippet', 'status'],
            notifySubscribers: true,
            requestBody: {
              snippet: {
                title: settings.title,
                description: firstPost?.message,
                ...(settings?.tags?.length
                  ? { tags: settings.tags.map((p) => p.label) }
                  : {}),
              },
              status: {
                privacyStatus: settings.type,
                selfDeclaredMadeForKids:
                  settings.selfDeclaredMadeForKids === 'yes',
              },
            },
            media: {
              body: Readable.fromWeb(mediaResponse.body as any),
            },
          },
          { timeout: 300_000 }
        ),
      true
    );

    if (settings?.thumbnail?.path) {
      // The video is already live. A thumbnail is best-effort: fetching or
      // setting it must never throw a retriable error, or Inngest would re-run
      // this step and upload the whole video again.
      try {
        const thumbnailResponse = await safeFetch(settings.thumbnail.path, {
          timeoutMs: 300_000,
        });
        if (!thumbnailResponse.ok) {
          this.logger.warn(
            `YouTube uploaded video ${all?.data?.id} but its thumbnail could not be fetched (${thumbnailResponse.status})`
          );
        } else {
          await this.runInConcurrent(async () =>
            youtubeClient.thumbnails.set(
              {
                videoId: all?.data?.id!,
                media: {
                  body: Readable.fromWeb(thumbnailResponse.body as any),
                },
              },
              { timeout: 300_000 }
            )
          );
        }
      } catch {
        // Do not log the raw error: a transport failure includes the thumbnail
        // URL, which can carry a token.
        this.logger.warn(
          `YouTube uploaded video ${all?.data?.id} but its thumbnail could not be set`
        );
      }
    }

    return [
      {
        id: firstPost.id,
        releaseURL: `https://www.youtube.com/watch?v=${all?.data?.id}`,
        postId: all?.data?.id!,
        status: 'success',
      },
    ];
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number,
    clientInformation?: ClientInformation
  ): Promise<AnalyticsData[]> {
    try {
      const endDate = dayjs().format('YYYY-MM-DD');
      const startDate = dayjs().subtract(date, 'day').format('YYYY-MM-DD');

      const youtubeClient = youtubeAnalyticsFor(
        this.channelClient(accessToken, clientInformation)
      );
      const { data } = await youtubeClient.reports.query({
        ids: 'channel==MINE',
        startDate,
        endDate,
        metrics:
          'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,likes,subscribersLost',
        dimensions: 'day',
        sort: 'day',
      });

      const columns = data?.columnHeaders?.map((p) => p.name)!;
      const mappedData = data?.rows?.map((p) => {
        return columns.reduce((acc, curr, index) => {
          acc[curr!] = p[index];
          return acc;
        }, {} as any);
      });

      const acc = [] as any[];
      acc.push({
        label: 'Estimated Minutes Watched',
        data: mappedData?.map((p: any) => ({
          total: p.estimatedMinutesWatched,
          date: p.day,
        })),
      });

      acc.push({
        label: 'Average View Duration',
        average: true,
        data: mappedData?.map((p: any) => ({
          total: p.averageViewDuration,
          date: p.day,
        })),
      });

      acc.push({
        label: 'Average View Percentage',
        average: true,
        data: mappedData?.map((p: any) => ({
          total: p.averageViewPercentage,
          date: p.day,
        })),
      });

      acc.push({
        label: 'Subscribers Gained',
        data: mappedData?.map((p: any) => ({
          total: p.subscribersGained,
          date: p.day,
        })),
      });

      acc.push({
        label: 'Subscribers Lost',
        data: mappedData?.map((p: any) => ({
          total: p.subscribersLost,
          date: p.day,
        })),
      });

      acc.push({
        label: 'Likes',
        data: mappedData?.map((p: any) => ({
          total: p.likes,
          date: p.day,
        })),
      });

      acc.push({
        label: 'Views',
        data: mappedData?.map((p: any) => ({
          total: p.views,
          date: p.day,
        })),
      });

      return acc;
    } catch (err) {
      return [];
    }
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number,
    clientInformation?: ClientInformation
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    try {
      const youtubeClient = youtubeFor(
        this.channelClient(accessToken, clientInformation)
      );

      // Fetch video statistics
      const response = await youtubeClient.videos.list({
        part: ['statistics', 'snippet'],
        id: [postId],
      });

      const video = response.data.items?.[0];

      if (!video || !video.statistics) {
        return [];
      }

      const stats = video.statistics;
      const result: AnalyticsData[] = [];

      if (stats.viewCount !== undefined) {
        result.push({
          label: 'Views',
          data: [{ total: String(stats.viewCount), date: today }],
        });
      }

      if (stats.likeCount !== undefined) {
        result.push({
          label: 'Likes',
          data: [{ total: String(stats.likeCount), date: today }],
        });
      }

      if (stats.commentCount !== undefined) {
        result.push({
          label: 'Comments',
          data: [{ total: String(stats.commentCount), date: today }],
        });
      }

      if (stats.favoriteCount !== undefined) {
        result.push({
          label: 'Favorites',
          data: [{ total: String(stats.favoriteCount), date: today }],
        });
      }

      return result;
    } catch (err) {
      console.error(
        'Error fetching YouTube post analytics:',
        (err as Error)?.message || 'unknown'
      );
      return [];
    }
  }

  override get commentsCapabilities() {
    return { read: true, reply: true, like: false };
  }

  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    cursor: string | undefined,
    _integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string; complete?: boolean }> {
    try {
      const youtubeClient = youtubeFor(
        this.channelClient(accessToken, clientInformation)
      );

      const response = await youtubeClient.commentThreads.list({
        part: ['snippet', 'replies'],
        videoId: postId,
        maxResults: 100,
        pageToken: cursor,
      });

      const mapComment = (
        comment: any,
        parentPlatformCommentId?: string,
        replyCount?: number
      ): SocialCommentDTO => {
        const snippet = comment?.snippet;
        return {
          platformCommentId: comment?.id || '',
          parentPlatformCommentId,
          author: {
            id: snippet?.authorChannelId?.value || '',
            name: snippet?.authorDisplayName || '',
            username: snippet?.authorChannelUrl || '',
            picture: snippet?.authorProfileImageUrl || '',
          },
          content: snippet?.textOriginal || '',
          createdAt: snippet?.publishedAt || '',
          likeCount: snippet?.likeCount || 0,
          ...(replyCount !== undefined ? { replyCount } : {}),
        };
      };

      const comments: SocialCommentDTO[] = [];
      const seenIds = new Set<string>();
      const pushComment = (comment: SocialCommentDTO) => {
        if (!comment.platformCommentId || seenIds.has(comment.platformCommentId)) {
          return;
        }
        seenIds.add(comment.platformCommentId);
        comments.push(comment);
      };
      let complete = true;
      // commentThreads.list embeds at most five replies per thread. The rest
      // must be paged through comments.list(parentId) or they vanish from the
      // authoritative set and get soft-deleted by reconciliation. The request
      // budget is per fetchComments call so one large thread cannot consume the
      // shared YouTube quota for every thread on the page.
      const MAX_REPLY_REQUESTS = 20;
      const REPLY_PAGE_SIZE = 100;
      let replyRequests = 0;

      for (const item of response.data.items || []) {
        const topLevel = item.snippet?.topLevelComment;
        const topLevelId = topLevel?.id || item.id || '';
        if (!topLevelId) continue;

        const totalReplies = Number(item.snippet?.totalReplyCount || 0);
        pushComment(
          mapComment({ ...topLevel, id: topLevelId }, undefined, totalReplies)
        );

        const inlineReplies: any[] = Array.isArray(item.replies?.comments)
          ? item.replies.comments
          : [];
        for (const reply of inlineReplies) {
          pushComment(mapComment(reply, topLevelId));
        }

        if (inlineReplies.length < totalReplies) {
          let replyPageToken: string | undefined;
          do {
            if (replyRequests >= MAX_REPLY_REQUESTS) {
              // The page is not a complete thread set, so reconciliation must
              // be skipped rather than deleting replies we never fetched.
              complete = false;
              break;
            }
            replyRequests += 1;

            const repliesResponse = await youtubeClient.comments.list({
              part: ['snippet'],
              parentId: topLevelId,
              maxResults: REPLY_PAGE_SIZE,
              pageToken: replyPageToken,
            });

            for (const reply of repliesResponse.data.items || []) {
              pushComment(mapComment(reply, topLevelId));
            }

            replyPageToken = repliesResponse.data.nextPageToken || undefined;
          } while (replyPageToken);
        }
      }

      const nextCursor = response.data.nextPageToken || undefined;

      return { comments, nextCursor, complete };
    } catch (err) {
      throw err;
    }
  }

  async createComment(
    id: string,
    accessToken: string,
    postId: string,
    message: string,
    _integration: Integration,
    clientInformation?: ClientInformation
  ) {
    let youtubeClient: ReturnType<typeof youtubeFor>;
    try {
      youtubeClient = youtubeFor(
        this.channelClient(accessToken, clientInformation)
      );
    } catch (err) {
      this.logger.error(
        `YouTube createComment error: ${redactError(
          (err as Error)?.message || String(err),
          240
        )}`
      );
      throw err;
    }

    // A root comment is created as a new thread; comments.insert only accepts
    // a real parent comment ID and is reserved for replies.
    let response: { data?: youtube_v3.Schema$CommentThread } | undefined;
    try {
      response = await youtubeClient.commentThreads.insert({
        part: ['snippet'],
        requestBody: {
          snippet: {
            videoId: postId,
            topLevelComment: {
              snippet: {
                textOriginal: message,
              },
            },
          },
        },
      });
    } catch (err) {
      const status = youtubeErrorStatus(err);
      this.logger.error(
        `YouTube createComment error: ${redactError(
          (err as Error)?.message || String(err),
          240
        )}`
      );
      // Preserve typed channel outcomes. A 4xx response is a definite
      // pre-write rejection, so translate it into a typed provider error:
      // 401 and bodies positively classified as auth/token failures become
      // RefreshTokenError, while other rejections (including 403
      // comments-disabled or insufficient-permission refusals) become a
      // sanitized BadBodyError. Without a response (timeout/connection
      // failure) or with a 5xx, the thread may already exist on YouTube, so the
      // outcome is ambiguous and non-retriable.
      if (
        isRefreshTokenError(err) ||
        err instanceof SocialRateLimitError ||
        err instanceof SocialCommentAmbiguousError ||
        (err instanceof Error &&
          (err.name === 'BadBodyError' || err.name === 'RefreshTokenError'))
      ) {
        throw err;
      }
      if (status !== undefined && status >= 400 && status < 500) {
        const handled = this.handleErrors(youtubeErrorBody(err));
        if (status === 401 || handled?.type === 'refresh-token') {
          throw new RefreshToken(
            this.identifier,
            '{}',
            '{}',
            handled?.type === 'refresh-token'
              ? handled.value
              : 'Token expired or invalid, please reconnect your YouTube account.'
          );
        }
        throw new BadBody(
          this.identifier,
          '{}',
          '{}',
          handled?.type === 'bad-body'
            ? handled.value
            : youtubeCommentRejectedMessage(status),
          status
        );
      }
      throw new SocialCommentAmbiguousError(
        this.identifier,
        YOUTUBE_COMMENT_AMBIGUOUS_MESSAGE
      );
    }

    const rawCommentId = response?.data?.id;
    const platformCommentId =
      typeof rawCommentId === 'string' ? rawCommentId.trim() : '';
    if (!platformCommentId) {
      this.logger.error(
        `YouTube createComment response missing comment id: ${redactError(
          JSON.stringify(response?.data ?? {}),
          240
        )}`
      );
      throw new SocialCommentAmbiguousError(
        this.identifier,
        YOUTUBE_COMMENT_AMBIGUOUS_MESSAGE
      );
    }

    const snippet = response?.data?.snippet?.topLevelComment?.snippet;

    return {
      platformCommentId,
      author: {
        id: snippet?.authorChannelId?.value || '',
        name: snippet?.authorDisplayName || '',
        username: snippet?.authorChannelUrl || '',
        picture: snippet?.authorProfileImageUrl || '',
      },
      content: snippet?.textOriginal || message,
      createdAt: snippet?.publishedAt || new Date().toISOString(),
    };
  }

  async replyToComment(
    id: string,
    accessToken: string,
    _postId: string,
    parentCommentId: string,
    message: string,
    _integration: Integration,
    clientInformation?: ClientInformation
  ) {
    let youtubeClient: ReturnType<typeof youtubeFor>;
    try {
      youtubeClient = youtubeFor(
        this.channelClient(accessToken, clientInformation)
      );
    } catch (err) {
      this.logger.error(
        `YouTube replyToComment error: ${redactError(
          (err as Error)?.message || String(err),
          240
        )}`
      );
      throw err;
    }

    let response:
      | { data?: youtube_v3.Schema$Comment }
      | undefined;
    try {
      response = await youtubeClient.comments.insert({
        part: ['snippet'],
        requestBody: {
          snippet: {
            parentId: parentCommentId,
            textOriginal: message,
          },
        },
      });
    } catch (err) {
      const status = youtubeErrorStatus(err);
      this.logger.error(
        `YouTube replyToComment error: ${redactError(
          (err as Error)?.message || String(err),
          240
        )}`
      );
      // Preserve typed channel outcomes. A 4xx response is a definite
      // pre-write rejection, so translate it into a typed provider error:
      // 401 and bodies positively classified as auth/token failures become
      // RefreshTokenError, while other rejections (including 403
      // comments-disabled or insufficient-permission refusals) become a
      // sanitized BadBodyError. Without a response (timeout/connection
      // failure) or with a 5xx, the reply may already exist on YouTube, so the
      // outcome is ambiguous and non-retriable.
      if (
        isRefreshTokenError(err) ||
        err instanceof SocialRateLimitError ||
        err instanceof SocialCommentAmbiguousError ||
        (err instanceof Error &&
          (err.name === 'BadBodyError' || err.name === 'RefreshTokenError'))
      ) {
        throw err;
      }
      if (status !== undefined && status >= 400 && status < 500) {
        const handled = this.handleErrors(youtubeErrorBody(err));
        if (status === 401 || handled?.type === 'refresh-token') {
          throw new RefreshToken(
            this.identifier,
            '{}',
            '{}',
            handled?.type === 'refresh-token'
              ? handled.value
              : 'Token expired or invalid, please reconnect your YouTube account.'
          );
        }
        throw new BadBody(
          this.identifier,
          '{}',
          '{}',
          handled?.type === 'bad-body'
            ? handled.value
            : youtubeCommentRejectedMessage(status),
          status
        );
      }
      throw new SocialCommentAmbiguousError(
        this.identifier,
        YOUTUBE_COMMENT_AMBIGUOUS_MESSAGE
      );
    }

    const rawCommentId = response?.data?.id;
    const platformCommentId =
      typeof rawCommentId === 'string' ? rawCommentId.trim() : '';
    if (!platformCommentId) {
      this.logger.error(
        `YouTube replyToComment response missing comment id: ${redactError(
          JSON.stringify(response?.data ?? {}),
          240
        )}`
      );
      throw new SocialCommentAmbiguousError(
        this.identifier,
        YOUTUBE_COMMENT_AMBIGUOUS_MESSAGE
      );
    }

    const snippet = response?.data?.snippet;

    return {
      platformCommentId,
      parentPlatformCommentId: parentCommentId,
      author: {
        id: snippet?.authorChannelId?.value || '',
        name: snippet?.authorDisplayName || '',
        username: snippet?.authorChannelUrl || '',
        picture: snippet?.authorProfileImageUrl || '',
      },
      content: snippet?.textOriginal || message,
      createdAt: snippet?.publishedAt || new Date().toISOString(),
    };
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new YoutubeProvider();

export const youtubeSocialModule: __ProviderModule<any, any> = {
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
