import {
  AnalyticsData,
  AnalyticsWindowOptions,
  AuthTokenDetails,
  ChannelSetupDescriptor,
  ClientInformation,
  DeletePostDetails,
  PostDetails,
  PostResponse,
  SocialCommentDTO,
  SocialPublishedPost,
  SocialProvider,
  ThreadsSettingsDto,
} from '@postmill-ai/provider-kernel';
import { makeId, makeOauthState } from '@postmill-ai/provider-kernel';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { Logger } from '@nestjs/common';
import dayjs from 'dayjs';
import { BadBody, SocialAbstract } from '@postmill-ai/provider-kernel';
import { capitalize, chunk } from 'lodash';
import { Plug } from '@postmill-ai/helpers/decorators/plug.decorator';
import { Integration } from '@prisma/client';
import { stripHtmlValidation } from '@postmill-ai/helpers/utils/strip.html.validation';
import { hasExtension } from '@postmill-ai/helpers/utils/has.extension';
import {
  isMetaGraphTokenError,
  isRefreshTokenError,
  redactError,
  runSocialDelete,
} from '@postmill-ai/provider-kernel';

import { metadata as providerMetadata } from './metadata';

// Hard stop for the published-post import: a cursor that never runs out must not
// keep paging forever.
const THREADS_IMPORT_MAX_PAGES = 100;

/**
 * Maximum days-back window a single analytics() call fetches. likes/replies/
 * reposts/quotes are total_value metrics that require one Graph request per
 * day, so callers fetch older history through offset windows / durable
 * backfill batches instead of one 90–400 day sequential burst.
 */
export const THREADS_ANALYTICS_MAX_WINDOW_DAYS = 30;

export class ThreadsProvider extends SocialAbstract implements SocialProvider {
  identifier = 'threads';
  name = 'Threads';
  isBetweenSteps = false;
  scopes = [
    'threads_basic',
    'threads_content_publish',
    'threads_delete',
    'threads_manage_replies',
    'threads_manage_insights',
    // 'threads_profile_discovery',
  ];
  override maxConcurrentJob = 2; // Threads has moderate rate limits
  analyticsMaxWindowDays = THREADS_ANALYTICS_MAX_WINDOW_DAYS;
  refreshCron = true;

  private readonly logger = new Logger(ThreadsProvider.name);

  override get commentsCapabilities() {
    return { read: true, reply: true, like: false };
  }

  editor = 'normal' as const;
  dto = ThreadsSettingsDto;

  // Beginner-friendly setup metadata for the per-tenant "Add channel" form.
  // The default callback URL is computed by the catalog
  // (IntegrationManager.getSocialProviderCatalog) — do NOT hardcode it here.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'oauth2',
    credentialFields: [
      {
        key: 'clientId',
        label: 'Threads App ID',
        placeholder: 'e.g. 1234567890123456',
        help: 'Meta for Developers → your app → Access the Threads API → Settings',
      },
      {
        key: 'clientSecret',
        label: 'Threads App Secret',
        secret: true,
        help: 'Meta for Developers → your app → Access the Threads API → Settings → Show next to Threads App Secret',
      },
    ],
    portalUrl: 'https://developers.facebook.com/apps',
    portalLabel: 'Meta for Developers',
    callbackInstructions:
      'In Meta for Developers → your app → Access the Threads API → Settings: paste this URL into Redirect Callback URLs and save.',
    setupSteps: [
      'Open Meta for Developers and create an app (or pick an existing one), choosing "Access the Threads API" as the use case.',
      'In the app dashboard, open Access the Threads API → Settings.',
      'Add the callback URL shown below to Redirect Callback URLs and save.',
      'Copy the Threads App ID and Threads App Secret (click Show) from the same Settings page into the fields below.',
    ],
  };

  maxLength() {
    return 500;
  }

  private _buildRedirectUri(pathSuffix: string): string {
    const frontendUrl = process.env.FRONTEND_URL || '';
    if (!frontendUrl) {
      throw new Error(
        `FRONTEND_URL is not configured (provider: ${this.identifier})`
      );
    }
    if (!frontendUrl.toLowerCase().startsWith('https://')) {
      throw new Error(
        `FRONTEND_URL must use HTTPS for OAuth redirects (provider: ${this.identifier})`
      );
    }
    const redirectUri = `${frontendUrl.replace(/\/+$/, '')}${pathSuffix}`;
    if (!this._isAllowedReturnUrl(redirectUri)) {
      throw new Error(
        `OAuth redirect URI ${redirectUri} is not allowed for provider ${this.identifier}. Add the origin to INTEGRATION_RETURN_URL_ALLOWLIST or set a secure FRONTEND_URL.`
      );
    }
    return redirectUri;
  }

  private _isAllowedReturnUrl(url: string): boolean {
    if (!url || typeof url !== 'string' || !url.toLowerCase().startsWith('https://')) {
      return false;
    }
    try {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) {
        return false;
      }
      const hostname = parsed.hostname.toLowerCase();
      if (
        hostname === 'localhost' ||
        hostname === '127.0.0.1' ||
        hostname === '::1' ||
        hostname === '[::1]' ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal') ||
        hostname.endsWith('.lan') ||
        /^10\./.test(hostname) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
        /^192\.168\./.test(hostname) ||
        /^169\.254\./.test(hostname)
      ) {
        return false;
      }
      const origin = parsed.origin.toLowerCase().replace(/\/+$/, '');
      const allowlist = (process.env.INTEGRATION_RETURN_URL_ALLOWLIST || '')
        .split(',')
        .map((s) => s.trim().toLowerCase().replace(/\/+$/, ''))
        .filter(Boolean);
      if (allowlist.includes(origin)) {
        return true;
      }
      const frontendOrigin = (process.env.FRONTEND_URL || '')
        .replace(/\/+$/, '')
        .toLowerCase();
      return origin === frontendOrigin;
    } catch {
      return false;
    }
  }

  override handleErrors(body: string):
    | {
        type: 'refresh-token' | 'bad-body';
        value: string;
      }
    | undefined {
    if (isMetaGraphTokenError(body)) {
      return { type: 'refresh-token', value: 'Threads access token expired' };
    }

    if (body.includes('2207051')) {
      return {
        type: 'bad-body',
        value:
          'Error from Meta: We restrict certain activity to protect our community',
      };
    }

    if (body.includes('The media could not be fetched from this URI')) {
      return {
        type: 'bad-body',
        value:
          "One of the media URLs is invalid or inaccessible, make sure it's being uploaded to Postmill first",
      };
    }
    if (body.includes('text must be at most 500 characters')) {
      return {
        type: 'bad-body',
        value: 'Post text exceeds 500 characters limit',
      };
    }

    return undefined;
  }

  async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
    const { access_token } = await (
      await this.fetch(
        `https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${refresh_token}`
      )
    ).json();

    const { id, name, username, picture } = await this.fetchUserInfo(
      access_token
    );

    return {
      id,
      name,
      accessToken: access_token,
      refreshToken: access_token,
      expiresIn: dayjs().add(58, 'days').unix() - dayjs().unix(),
      picture: picture || '',
      username: '',
    };
  }

  async generateAuthUrl(clientInformation?: ClientInformation) {
    const state = makeOauthState();
    return {
      url:
        'https://www.threads.net/oauth/authorize' +
        `?client_id=${clientInformation?.client_id || ''}` +
        `&redirect_uri=${encodeURIComponent(
          this._buildRedirectUri('/integrations/social/threads')
        )}` +
        `&state=${state}` +
        `&scope=${encodeURIComponent(this.scopes.join(','))}`,
      codeVerifier: makeId(10),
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
    const getAccessToken = await (
      await this.fetch(
        'https://graph.threads.net/oauth/access_token' +
          `?client_id=${clientInformation?.client_id || ''}` +
          `&redirect_uri=${encodeURIComponent(
            this._buildRedirectUri('/integrations/social/threads')
          )}` +
          `&grant_type=authorization_code` +
          `&client_secret=${clientInformation?.client_secret || ''}` +
          `&code=${params.code}`
      )
    ).json();

    const { access_token } = await (
      await this.fetch(
        'https://graph.threads.net/access_token' +
          '?grant_type=th_exchange_token' +
          `&client_secret=${clientInformation?.client_secret || ''}` +
          `&access_token=${getAccessToken.access_token}`
      )
    ).json();

    const { id, name, username, picture } = await this.fetchUserInfo(
      access_token
    );

    return {
      id,
      name,
      accessToken: access_token,
      refreshToken: access_token,
      expiresIn: dayjs().add(58, 'days').unix() - dayjs().unix(),
      picture: picture || '',
      username: username,
    };
  }

  private readonly maxContainerStatusAttempts = 60;
  private readonly containerStatusDeadlineMs = 10 * 60 * 1000;

  private async checkLoaded(
    mediaContainerId: string,
    accessToken: string
  ): Promise<boolean> {
    const deadline = Date.now() + this.containerStatusDeadlineMs;
    let attempts = 0;

    while (attempts < this.maxContainerStatusAttempts && Date.now() < deadline) {
      const { status, id, error_message } = await (
        await this.fetch(
          `https://graph.threads.net/v1.0/${mediaContainerId}?fields=status,error_message&access_token=${accessToken}`,
          {},
          this.identifier
        )
      ).json();

      if (status === 'ERROR') {
        throw new Error(id);
      }

      if (status === 'FINISHED') {
        await timer(2000);
        return true;
      }

      attempts += 1;

      // Only sleep if we are going to poll again.
      if (attempts < this.maxContainerStatusAttempts && Date.now() < deadline) {
        await timer(2200);
      }
    }

    throw new Error(
      `Threads media container ${mediaContainerId} did not finish processing after ${this.maxContainerStatusAttempts} attempts / ${this.containerStatusDeadlineMs / 60000} minutes`
    );
  }

  private async fetchUserInfo(accessToken: string) {
    const { id, username, threads_profile_picture_url } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/me?fields=id,username,threads_profile_picture_url&access_token=${accessToken}`
      )
    ).json();

    return {
      id,
      name: username,
      picture: threads_profile_picture_url || '',
      username,
    };
  }

  private async createSingleMediaContent(
    userId: string,
    accessToken: string,
    media: { path: string },
    message: string,
    isCarouselItem = false,
    replyToId?: string
  ): Promise<string> {
    const mediaType = hasExtension(media.path, 'mp4')
      ? 'video_url'
      : 'image_url';
    const mediaParams = new URLSearchParams({
      ...(mediaType === 'video_url' ? { video_url: media.path } : {}),
      ...(mediaType === 'image_url' ? { image_url: media.path } : {}),
      ...(isCarouselItem ? { is_carousel_item: 'true' } : {}),
      ...(replyToId ? { reply_to_id: replyToId } : {}),
      media_type: mediaType === 'video_url' ? 'VIDEO' : 'IMAGE',
      text: message,
      access_token: accessToken,
    });

    const { id: mediaId } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/${userId}/threads?${mediaParams.toString()}`,
        {
          method: 'POST',
        },
        this.identifier
      )
    ).json();

    return mediaId;
  }

  private async createCarouselContent(
    userId: string,
    accessToken: string,
    media: { path: string }[],
    message: string,
    replyToId?: string
  ): Promise<string> {
    // Create each media item
    const mediaIds = [];
    for (const mediaItem of media) {
      const mediaId = await this.createSingleMediaContent(
        userId,
        accessToken,
        mediaItem,
        message,
        true
      );
      mediaIds.push(mediaId);
    }

    // Wait for all media to be loaded
    await Promise.all(
      mediaIds.map((id: string) => this.checkLoaded(id, accessToken))
    );

    // Create carousel container
    const params = new URLSearchParams({
      text: message,
      media_type: 'CAROUSEL',
      children: mediaIds.join(','),
      ...(replyToId ? { reply_to_id: replyToId } : {}),
      access_token: accessToken,
    });

    const { id: containerId } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/${userId}/threads?${params.toString()}`,
        {
          method: 'POST',
        },
        this.identifier
      )
    ).json();

    return containerId;
  }

  private async createTextContent(
    userId: string,
    accessToken: string,
    message: string,
    replyToId?: string,
    quoteId?: string
  ): Promise<string> {
    const form = new FormData();
    form.append('media_type', 'TEXT');
    form.append('text', message);
    form.append('access_token', accessToken);

    if (replyToId) {
      form.append('reply_to_id', replyToId);
    }

    if (quoteId) {
      form.append('quote_post_id', quoteId);
    }

    const { id: contentId, ...all } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/${userId}/threads`,
        {
          method: 'POST',
          body: form,
        },
        this.identifier
      )
    ).json();

    return contentId;
  }

  private async publishContainer(
    userId: string,
    accessToken: string,
    creationId: string
  ): Promise<string> {
    await this.checkLoaded(creationId, accessToken);

    const { id: threadId } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/${userId}/threads_publish?creation_id=${creationId}&access_token=${accessToken}`,
        {
          method: 'POST',
        },
        this.identifier
      )
    ).json();

    return threadId;
  }

  private async publishThread(
    userId: string,
    accessToken: string,
    creationId: string
  ): Promise<{ threadId: string; permalink: string }> {
    const threadId = await this.publishContainer(
      userId,
      accessToken,
      creationId
    );

    // The thread is already public. Never let a failed permalink read escape —
    // Inngest would re-run threads_publish and duplicate it. Fall back to the
    // id we already have (with no URL) instead.
    let permalink = '';
    try {
      ({ permalink } = await (
        await this.fetch(
          `https://graph.threads.net/v1.0/${threadId}?fields=id,permalink&access_token=${accessToken}`
        )
      ).json());
    } catch {
      // Do not log the raw error: a transport timeout includes the request URL,
      // and the URL carries the access token.
      this.logger.warn(
        `Threads published ${threadId} but its permalink could not be read`
      );
    }

    return { threadId, permalink: permalink || '' };
  }

  private async createThreadContent(
    userId: string,
    accessToken: string,
    postDetails: PostDetails,
    replyToId?: string,
    quoteId?: string
  ): Promise<string> {
    // Handle content creation based on media type
    if (!postDetails.media || postDetails.media.length === 0) {
      // Text-only content
      return await this.createTextContent(
        userId,
        accessToken,
        postDetails.message,
        replyToId,
        quoteId
      );
    } else if (postDetails.media.length === 1) {
      // Single media content
      return await this.createSingleMediaContent(
        userId,
        accessToken,
        postDetails.media[0],
        postDetails.message,
        false,
        replyToId
      );
    } else {
      // Carousel content
      return await this.createCarouselContent(
        userId,
        accessToken,
        postDetails.media,
        postDetails.message,
        replyToId
      );
    }
  }

  async deletePost(
    _userId: string,
    accessToken: string,
    postDetails: DeletePostDetails
  ) {
    return runSocialDelete(() =>
      this.fetch(
        `https://graph.threads.net/v1.0/${encodeURIComponent(
          postDetails.releaseId
        )}?access_token=${encodeURIComponent(accessToken)}`,
        { method: 'DELETE' },
        this.identifier
      )
    );
  }

  async post(
    userId: string,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
    }>[]
  ): Promise<PostResponse[]> {
    if (!postDetails.length) {
      return [];
    }

    const [firstPost] = postDetails;

    // Create the initial thread
    const initialContentId = await this.createThreadContent(
      userId,
      accessToken,
      firstPost
    );

    // Publish the thread
    const { threadId, permalink } = await this.publishThread(
      userId,
      accessToken,
      initialContentId
    );

    // Return the main post response
    return [
      {
        id: firstPost.id,
        postId: threadId,
        status: 'success',
        releaseURL: permalink,
      },
    ];
  }

  async comment(
    userId: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
    }>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    if (!postDetails.length) {
      return [];
    }

    const [commentPost] = postDetails;
    const replyToId = lastCommentId || postId;

    // Create reply content
    const replyContentId = await this.createThreadContent(
      userId,
      accessToken,
      commentPost,
      replyToId
    );

    // Publish the reply
    const { threadId: replyThreadId, permalink } = await this.publishThread(
      userId,
      accessToken,
      replyContentId
    );

    return [
      {
        id: commentPost.id,
        postId: replyThreadId,
        status: 'success',
        releaseURL: permalink,
      },
    ];
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number,
    _clientInformation?: ClientInformation,
    options?: AnalyticsWindowOptions
  ): Promise<AnalyticsData[]> {
    // Bound every call to a small window of day requests. Callers that need
    // older history pass options.offsetDays (durable backfill batches),
    // instead of one 90–400 day sequential Graph burst.
    const requestedDays = Number.isFinite(date)
      ? Math.max(0, Math.floor(date))
      : 0;
    const days = Math.min(requestedDays, THREADS_ANALYTICS_MAX_WINDOW_DAYS);
    const offsetDays = Number.isFinite(options?.offsetDays)
      ? Math.max(0, Math.floor(options!.offsetDays!))
      : 0;
    const end = dayjs().startOf('day').subtract(offsetDays, 'day');
    const start = end.subtract(days, 'day');

    // views is a daily series, but likes/replies/reposts/quotes are total_value
    // metrics: a multi-day request returns ONE aggregate for the whole range.
    // Ask for a one-day window per day instead, so each stored point is the
    // activity for that day rather than the range total re-stamped on today.
    const byLabel = new Map<string, AnalyticsData>();
    let cursor = start;

    while (cursor.isBefore(end) || cursor.isSame(end, 'day')) {
      try {
        const { data } = await (
          await this.fetch(
            `https://graph.threads.net/v1.0/${id}/threads_insights?metric=views,likes,replies,reposts,quotes&access_token=${accessToken}&period=day&since=${cursor
              .startOf('day')
              .unix()}&until=${cursor.endOf('day').unix()}`,
            {},
            `threads analytics daily (${id}) ${cursor.format('YYYY-MM-DD')}`
          )
        ).json();

        const day = cursor.format('YYYY-MM-DD');
        for (const d of data || []) {
          const label = capitalize(d.name);
          const entry = byLabel.get(label) || { label, data: [] };

          if (d.total_value) {
            entry.data.push({
              total: String(d.total_value.value),
              date: day,
            });
          } else {
            for (const value of d.values || []) {
              entry.data.push({
                total: String(value.value),
                date: dayjs(value.end_time).format('YYYY-MM-DD'),
              });
            }
          }

          byLabel.set(label, entry);
        }
      } catch (err) {
        // Auth failures must bubble up so the caller refreshes/reconnects the
        // channel. Non-auth failures keep every day already fetched instead of
        // discarding the whole window.
        if (isRefreshTokenError(err)) throw err;
        this.logger.warn('Threads analytics daily request failed', {
          integrationId: id,
          day: cursor.format('YYYY-MM-DD'),
          error: redactError((err as Error)?.message ?? '', 240),
        });
        break;
      }

      cursor = cursor.add(1, 'day');
    }

    return Array.from(byLabel.values());
  }

  @Plug({
    identifier: 'threads-autoPlugPost',
    title: 'Auto plug post',
    description:
      'When a post reaches a certain number of likes, add another post to it so your followers get a notification about your promotion',
    runEveryMilliseconds: 21600000,
    totalRuns: 3,
    fields: [
      {
        name: 'likesAmount',
        type: 'number',
        placeholder: 'Amount of likes',
        description: 'The amount of likes to trigger the plug',
        validation: /^\d+$/,
      },
      {
        name: 'post',
        type: 'richtext',
        placeholder: 'Post to plug',
        description: 'Message content to plug',
        validation: /^[\s\S]{3,}$/g,
      },
    ],
  })
  async autoPlugPost(
    integration: Integration,
    id: string,
    fields: { likesAmount: string; post: string }
  ) {
    const { data } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/${id}/insights?metric=likes&access_token=${integration.token}`
      )
    ).json();

    const {
      values: [value],
    } = data.find((p: any) => p.name === 'likes');

    if (value.value >= fields.likesAmount) {
      await timer(2000);

      const form = new FormData();
      form.append('media_type', 'TEXT');
      form.append('text', stripHtmlValidation('normal', fields.post, true));
      form.append('reply_to_id', id);
      form.append('access_token', integration.token);

      const { id: replyId } = await (
        await this.fetch('https://graph.threads.net/v1.0/me/threads', {
          method: 'POST',
          body: form,
        })
      ).json();

      await (
        await this.fetch(
          `https://graph.threads.net/v1.0/${integration.internalId}/threads_publish?creation_id=${replyId}&access_token=${integration.token}`,
          {
            method: 'POST',
          }
        )
      ).json();
      return true;
    }

    return false;
  }

  async listPublishedPosts(
    id: string,
    accessToken: string,
    since: Date,
    limit: number
  ): Promise<SocialPublishedPost[]> {
    const fields = 'id,text,media_type,media_url,permalink,timestamp,thumbnail_url,reply_to';
    const childrenField = 'children{id,media_type,media_url,thumbnail_url}';
    const url = (includeChildren: boolean, cursor?: string) => {
      const query = `fields=${fields}${includeChildren ? `,${childrenField}` : ''}&limit=${Math.min(limit, 100)}&access_token=${encodeURIComponent(accessToken)}`;
      return `https://graph.threads.net/v1.0/${encodeURIComponent(id)}/threads?${query}${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`;
    };

    const posts: any[] = [];
    const seenCursors = new Set<string>();
    const sinceDate = dayjs(since);
    let cursor: string | undefined;
    let reachedDateBoundary = false;
    let pages = 0;

    while (
      posts.length < limit &&
      !reachedDateBoundary &&
      pages < THREADS_IMPORT_MAX_PAGES
    ) {
      pages += 1;
      let response: any;
      try {
        response = await (await this.fetch(url(true, cursor))).json();
      } catch (error) {
        // Keep the account import alive if the API rejects nested field
        // expansion: retry without `children` so carousels import without
        // media instead of the whole channel importing nothing. Only a Graph
        // invalid-parameter error (code 100) is a field rejection; other 400s
        // (throttling, permissions, malformed tokens) must still surface.
        const { status, json } = error as { status?: number; json?: string };
        let code: unknown;
        try {
          code = JSON.parse(json || '{}')?.error?.code;
        } catch {
          code = undefined;
        }
        if (status !== 400 || code !== 100) throw error;
        this.logger.warn(
          `Threads published-post query rejected the children field; retrying without carousel children: ${(error as Error).message}`
        );
        response = await (await this.fetch(url(false, cursor))).json();
      }

      for (const post of response?.data || []) {
        const publishedAt = dayjs(post.timestamp);
        if (publishedAt.isValid() && publishedAt.isBefore(sinceDate)) {
          reachedDateBoundary = true;
          break;
        }
        if (
          !post.id ||
          !post.permalink ||
          post.reply_to ||
          !publishedAt.isValid()
        ) {
          continue;
        }
        posts.push(post);
        if (posts.length >= limit) break;
      }

      const nextCursor: string | undefined =
        response?.paging?.cursors?.after;
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return posts.slice(0, limit).map((post: any) => {
      let mediaItems = [post];
      if (post.media_type === 'CAROUSEL_ALBUM') {
        const children = post.children?.data;
        if (!Array.isArray(children) || children.length === 0) {
          this.logger.warn(
            `Threads carousel ${post.id} has no children data; importing post without media`
          );
        }
        mediaItems = Array.isArray(children) ? children : [];
      }

      const media = mediaItems
        .filter((item: any) => ['IMAGE', 'VIDEO'].includes(item.media_type) && item.media_url)
        .map((item: any) => ({
          type: item.media_type === 'VIDEO' ? ('video' as const) : ('image' as const),
          path: item.media_url,
          thumbnail: item.media_type === 'VIDEO' ? item.thumbnail_url || undefined : undefined,
        }));

      return {
        id: post.id,
        url: post.permalink,
        text: post.text || '',
        publishedAt: dayjs(post.timestamp).toISOString(),
        media,
      };
    });
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    try {
      // Fetch thread insights from Threads API
      const { data } = await (
        await this.fetch(
          `https://graph.threads.net/v1.0/${postId}/insights?metric=views,likes,replies,reposts,quotes&access_token=${accessToken}`
        )
      ).json();

      if (!data || data.length === 0) {
        return [];
      }

      const result: AnalyticsData[] = [];

      for (const metric of data) {
        const value = metric.values?.[0]?.value ?? metric.total_value?.value;
        if (value === undefined) continue;

        let label = '';

        switch (metric.name) {
          case 'views':
            label = 'Views';
            break;
          case 'likes':
            label = 'Likes';
            break;
          case 'replies':
            label = 'Replies';
            break;
          case 'reposts':
            label = 'Reposts';
            break;
          case 'quotes':
            label = 'Quotes';
            break;
        }

        if (label) {
          result.push({
            label,
            data: [{ total: String(value), date: today }],
          });
        }
      }

      return result;
    } catch (err) {
      this.logger.warn('Error fetching Threads post analytics');
      return [];
    }
  }

  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    cursor: string | undefined,
    _integration: Integration
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string }> {
    try {
      let url = `https://graph.threads.net/v1.0/${postId}/replies?access_token=${accessToken}&fields=id,text,username,permalink,timestamp,like_count,replies&limit=50`;

      if (cursor) {
        url += `&after=${cursor}`;
      }

      const { data, paging, error } = await (
        await this.fetch(url)
      ).json() as any;

      // See agents/providers/social.md §7: an empty list is authoritative for
      // comment reconciliation, so a 2xx error envelope or a body without a
      // `data` array must throw instead of looking like "no comments".
      if (error) {
        const detail = typeof error?.message === 'string' && error.message.trim();
        throw new BadBody(
          this.identifier,
          JSON.stringify({ data, paging, error }),
          '{}',
          detail || 'Threads comment fetch failed'
        );
      }

      if (!Array.isArray(data)) {
        throw new BadBody(
          this.identifier,
          JSON.stringify({ data, paging }),
          '{}',
          'Threads comment fetch returned a malformed response'
        );
      }

      const comments: SocialCommentDTO[] = data.map((reply: any) => ({
        platformCommentId: reply.id,
        author: {
          // Threads replies expose only the handle, never an author id; sync
          // falls back to matching the channel profile for Threads.
          id: '',
          name: reply.username || '',
          username: reply.username,
        },
        content: reply.text || '',
        createdAt: reply.timestamp || '',
        likeCount: reply.like_count,
        replyCount: reply.replies?.data?.length,
        raw: reply,
      }));

      const nextCursor = paging?.cursors?.after || undefined;

      return { comments, nextCursor };
    } catch (err) {
      throw err;
    }
  }

  async replyToComment(
    id: string,
    accessToken: string,
    _postId: string,
    parentCommentId: string,
    message: string,
    integration: Integration
  ) {
    try {
      // Threads replies are published like any other post: create a text media
      // container that replies to the selected post/comment, then publish that
      // container. `/{postId}/replies` is the read endpoint and cannot publish.
      const containerId = await this.createTextContent(
        id,
        accessToken,
        message,
        parentCommentId
      );

      // Publish only; the reply does not need the permalink that
      // `publishThread` fetches for regular posts. Failing there would report
      // an already-published reply as failed and a retry would duplicate it.
      const threadId = await this.publishContainer(
        id,
        accessToken,
        containerId
      );

      return {
        platformCommentId: threadId,
        parentPlatformCommentId: parentCommentId,
        author: {
          id: integration?.internalId || id,
          name: integration?.name || '',
          username: integration?.profile || '',
          picture: integration?.picture || undefined,
        },
        content: message,
        createdAt: new Date().toISOString(),
      };
    } catch (err) {
      this.logger.error(
        `Threads replyToComment error: ${redactError(
          (err as Error)?.message || String(err),
          240
        )}`
      );
      throw err;
    }
  }

  // override async mention(
  //   token: string,
  //   data: { query: string },
  //   id: string,
  //   integration: Integration
  // ) {
  //   const p = await (
  //     await fetch(
  //       `https://graph.threads.net/v1.0/profile_lookup?username=${data.query}&access_token=${integration.token}`
  //     )
  //   ).json();
  //
  //   return [
  //     {
  //       id: String(p.id),
  //       label: p.name,
  //       image: p.profile_picture_url,
  //     },
  //   ];
  // }
  //
  // mentionFormat(idOrHandle: string, name: string) {
  //   return `@${idOrHandle}`;
  // }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new ThreadsProvider();

export const threadsSocialModule: __ProviderModule<any, any> = {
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
