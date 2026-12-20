import {
  TweetV2,
  TwitterApi,
  type ITwitterApiClientPlugin,
  type TwitterApiTokens,
  type TwitterResponse,
} from 'twitter-api-v2';
import { createHmac, randomBytes } from 'crypto';
import {
  AnalyticsData,
  AnalyticsDataList,
  incompleteAnalytics,
  AuthTokenDetails,
  ChannelSetupDescriptor,
  ClientInformation,
  DeletePostDetails,
  isRefreshTokenError,
  PostDetails,
  PostResponse,
  SocialCommentAmbiguousError,
  SocialCommentDTO,
  SocialPublishedPost,
  SocialProvider,
  SocialRateLimitError,
} from '@postmill-ai/provider-kernel';
import { lookup } from 'mime-types';
import sharp from 'sharp';
import { readOrFetch } from '@postmill-ai/helpers/utils/read.or.fetch';
import { SocialAbstract } from '@postmill-ai/provider-kernel';
import { Plug } from '@postmill-ai/helpers/decorators/plug.decorator';
import { Integration } from '@prisma/client';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { PostPlug } from '@postmill-ai/helpers/decorators/post.plug';
import dayjs from 'dayjs';
import { uniqBy } from 'lodash';
import { Logger } from '@nestjs/common';
import { stripHtmlValidation } from '@postmill-ai/helpers/utils/strip.html.validation';
import { stripLinks as removeLinks } from '@postmill-ai/helpers/utils/strip.links';
import { XDto } from '@postmill-ai/provider-kernel';
import { Rules } from '@postmill-ai/provider-kernel';
import {
  hasExtension,
  stripUrlQuery,
} from '@postmill-ai/helpers/utils/has.extension';
import { runSocialDelete } from '@postmill-ai/provider-kernel';

import { metadata as providerMetadata } from './metadata';
@Rules(
  `X can have maximum 4 pictures, or maximum one video, it can also be without attachments ${
    process.env.STRIP_LINKS_FROM_X_POSTS
      ? 'do not add links, they will be stripped from the post'
      : ''
  }`
)
export class XProvider extends SocialAbstract implements SocialProvider {
  private readonly logger = new Logger(XProvider.name);
  identifier = 'x';
  name = 'X';
  isBetweenSteps = false;
  scopes = [] as string[];
  stripLinks = () => !!process.env.STRIP_LINKS_FROM_X_POSTS;
  override maxConcurrentJob = 1; // X has strict rate limits (300 posts per 3 hours)
  toolTip =
    'You will be logged in into your current account, if you would like a different account, change it first on X';

  editor = 'normal' as const;
  dto = XDto;

  // Beginner-friendly setup metadata for the per-tenant "Add channel" form.
  // The default callback URL is computed by the catalog
  // (IntegrationManager.getSocialProviderCatalog) — do NOT hardcode it here.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'oauth1',
    credentialFields: [
      {
        key: 'clientId',
        label: 'API Key (Consumer Key)',
        placeholder: 'e.g. a1b2c3d4e5…',
        help: 'X Developer Portal → your app → Keys and tokens → Consumer Keys',
      },
      {
        key: 'clientSecret',
        label: 'API Secret (Consumer Secret)',
        secret: true,
        help: 'X Developer Portal → your app → Keys and tokens → Consumer Keys',
      },
    ],
    portalUrl: 'https://developer.x.com/en/portal/dashboard',
    portalLabel: 'X Developer Portal',
    callbackInstructions:
      "In the X Developer Portal → your app → User authentication settings: set Type of App to 'Web App, Automated App or Bot', enable OAuth 1.0a with Read and write permissions, and add this Callback URI.",
    setupSteps: [
      'Open the X Developer Portal and create a project + app (or pick an existing one).',
      "Under User authentication settings, set Type of App to 'Web App, Automated App or Bot' and enable OAuth 1.0a with Read and write permissions.",
      'Add the Callback URI shown below to the allowed Callback URIs list.',
      'Copy the API Key and API Secret from Keys and tokens → Consumer Keys into the fields below.',
    ],
  };

  maxLength(additionalSettings?: any) {
    // Accepts either the parsed additionalSettings array (from validation) or a
    // plain boolean (legacy callers). "Verified" => premium => higher limit.
    const isTwitterPremium = Array.isArray(additionalSettings)
      ? !!additionalSettings.find((p: any) => p?.title === 'Verified')?.value
      : !!additionalSettings;
    return isTwitterPremium ? 4000 : 280;
  }

  override handleErrors(body: string):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry';
        value: string;
      }
    | undefined {
    if (body.includes('You are not permitted to perform this action')) {
      return {
        type: 'bad-body',
        value:
          'There is a problem posting, please edit your post and check character count and media attachments',
      };
    }
    if (body.includes('Service Unavailable')) {
      return {
        type: 'retry',
        value: 'X is currently unavailable, please try again later',
      };
    }
    if (body.includes('maximum of one cashtag')) {
      return {
        type: 'bad-body',
        value: 'There can be maximum of one cashtag ($SYMBOL) per post',
      };
    }
    if (body.includes('maximum of 4 items')) {
      return {
        type: 'bad-body',
        value: 'There must be a maximum of 4 items per post',
      };
    }
    if (body.includes('Unsupported Authentication')) {
      return {
        type: 'refresh-token',
        value: 'X authentication has expired, please reconnect your account',
      };
    }

    if (body.includes('You are not allowed to create a Tweet')) {
      return {
        type: 'bad-body',
        value: 'You are not allowed to create a post with duplicate content',
      }
    }

    if (body.includes('usage-capped')) {
      return {
        type: 'bad-body',
        value: 'Posting failed - capped reached. Please try again later',
      };
    }

    if (body.includes('user-suspended')) {
      return {
        type: 'bad-body',
        value:
          'Your X account has been suspended, please reconnect with another account',
      };
    }
    if (body.includes('duplicate-rules')) {
      return {
        type: 'bad-body',
        value:
          'You have already posted this post, please wait before posting again',
      };
    }
    if (body.includes('Your account is not permitted to access this feature')) {
      return {
        type: 'bad-body',
        value:
          'X blocked your request',
      };
    }
    if (body.includes('The Tweet contains an invalid URL.')) {
      return {
        type: 'bad-body',
        value: 'The Tweet contains a URL that is not allowed on X',
      };
    }
    if (
      body.includes(
        'This user is not allowed to post a video longer than 2 minutes'
      )
    ) {
      return {
        type: 'bad-body',
        value:
          'The video you are trying to post is longer than 2 minutes, which is not allowed for this account',
      };
    }
    return undefined;
  }

  @Plug({
    identifier: 'x-autoRepostPost',
    title: 'Auto Repost Posts',
    disabled: !!process.env.DISABLE_X_ANALYTICS,
    description:
      'When a post reaches a certain number of likes, repost it to increase engagement (1 week old posts)',
    runEveryMilliseconds: 21600000,
    totalRuns: 3,
    fields: [
      {
        name: 'likesAmount',
        type: 'number',
        placeholder: 'Amount of likes',
        description: 'The amount of likes to trigger the repost',
        validation: /^\d+$/,
      },
    ],
  })
  async autoRepostPost(
    integration: Integration,
    id: string,
    fields: { likesAmount: string },
    clientInformation?: ClientInformation
  ) {
    // @ts-ignore
    const [accessTokenSplit, accessSecretSplit] = integration.token.split(':');
    // Sign as the X app bound to this channel, exactly like posting; the org's
    // primary app may be a different app (KAN-1556).
    const appKey = clientInformation?.client_id || '';
    const appSecret = clientInformation?.client_secret || '';
    const client = this.twitterApi({
      appKey,
      appSecret,
      accessToken: accessTokenSplit,
      accessSecret: accessSecretSplit,
    });

    if (
      (await client.v2.tweetLikedBy(id)).meta.result_count >=
      +fields.likesAmount
    ) {
      await timer(2000);
      await client.v2.retweet(integration.internalId, id);
      return true;
    }

    return false;
  }

  @PostPlug({
    identifier: 'x-repost-post-users',
    title: 'Add Re-posters',
    description: 'Add accounts to repost your post',
    pickIntegration: ['x'],
    fields: [],
  })
  async repostPostUsers(
    integration: Integration,
    originalIntegration: Integration,
    postId: string,
    information: any,
    clientInformation?: ClientInformation
  ) {
    const [accessTokenSplit, accessSecretSplit] = integration.token.split(':');
    // The re-posting account signs with the app bound to its channel, matching
    // posting (KAN-1556).
    const appKey = clientInformation?.client_id || '';
    const appSecret = clientInformation?.client_secret || '';
    const client = this.twitterApi({
      appKey,
      appSecret,
      accessToken: accessTokenSplit,
      accessSecret: accessSecretSplit,
    });

    const {
      data: { id },
    } = await client.v2.me();

    try {
      await client.v2.retweet(id, postId);
    } catch (err) {
      /** nothing **/
    }
  }

  @Plug({
    identifier: 'x-autoPlugPost',
    title: 'Auto plug post',
    disabled: !!process.env.DISABLE_X_ANALYTICS,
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
    fields: { likesAmount: string; post: string },
    clientInformation?: ClientInformation
  ) {
    // @ts-ignore
    const [accessTokenSplit, accessSecretSplit] = integration.token.split(':');
    // Sign as the X app bound to this channel, exactly like posting (KAN-1556).
    const appKey = clientInformation?.client_id || '';
    const appSecret = clientInformation?.client_secret || '';
    const client = this.twitterApi({
      appKey,
      appSecret,
      accessToken: accessTokenSplit,
      accessSecret: accessSecretSplit,
    });

    if (
      (await client.v2.tweetLikedBy(id)).meta.result_count >=
      +fields.likesAmount
    ) {
      await timer(2000);

      const plugText = stripHtmlValidation('normal', fields.post, true);
      await client.v2.tweet({
        text: this.stripLinks() ? removeLinks(plugText) : plugText,
        reply: { in_reply_to_tweet_id: id },
      });
      return true;
    }

    return false;
  }

  async refreshToken(): Promise<AuthTokenDetails> {
    return {
      id: '',
      name: '',
      accessToken: '',
      refreshToken: '',
      expiresIn: 0,
      picture: '',
      username: '',
    };
  }

  async generateAuthUrl(clientInformation?: ClientInformation) {
    const appKey = clientInformation?.client_id || '';
    const appSecret = clientInformation?.client_secret || '';
    const client = this.twitterApi({
      appKey,
      appSecret,
    });
    const { url, oauth_token, oauth_token_secret } =
      await client.generateAuthLink(
        (clientInformation?.instanceUrl || process.env.FRONTEND_URL) +
          `/integrations/social/x`,
        {
          authAccessType: 'write',
          linkMode: 'authenticate',
          forceLogin: false,
        }
      );
    return {
      url,
      codeVerifier: oauth_token + ':' + oauth_token_secret,
      state: oauth_token,
    };
  }

  async authenticate(params: { code: string; codeVerifier: string }, clientInformation?: ClientInformation) {
    const { code, codeVerifier } = params;
    const [oauth_token, oauth_token_secret] = codeVerifier.split(':');

    const appKey = clientInformation?.client_id || '';
    const appSecret = clientInformation?.client_secret || '';
    const startingClient = this.twitterApi({
      appKey,
      appSecret,
      accessToken: oauth_token,
      accessSecret: oauth_token_secret,
    });

    const { accessToken, client, accessSecret } = await startingClient.login(
      code
    );

    const {
      data: { username, verified, profile_image_url, name, id },
    } = await client.v2.me({
      'user.fields': [
        'username',
        'verified',
        'verified_type',
        'profile_image_url',
        'name',
      ],
    });

    return {
      id: String(id),
      accessToken: accessToken + ':' + accessSecret,
      name,
      refreshToken: '',
      expiresIn: 999999999,
      picture: profile_image_url || '',
      username,
      additionalSettings: [
        {
          title: 'Verified',
          description: 'Is this a verified user? (Premium)',
          type: 'checkbox' as const,
          value: verified,
        },
      ],
    };
  }

  // twitter-api-v2 only speaks through Node's https.request and exposes no
  // dispatcher/fetch option. When a per-channel VPN dispatcher is active,
  // install a pre-request plugin that hands the library's already-signed
  // request to SocialAbstract.fetch(), which applies the VPN dispatcher plus the
  // usual SSRF, timeout and retry posture. With no dispatcher the client is
  // constructed exactly as before (direct egress, unchanged behaviour).
  private twitterApi(tokens: TwitterApiTokens): TwitterApi {
    const dispatcher = this.getVpnDispatcher();
    if (!dispatcher) {
      return new TwitterApi(tokens);
    }

    const plugin: ITwitterApiClientPlugin = {
      onBeforeRequestConfig: async ({ client, params }) => {
        const maker = client as unknown as {
          getHttpRequestArgs: (request: typeof params) => {
            url: URL;
            method: string;
            headers: Record<string, string>;
            body?: BodyInit | null;
          };
        };
        const request = maker.getHttpRequestArgs(params);
        const response = await this.fetch(
          request.url.toString(),
          {
            method: request.method,
            headers: request.headers,
            body: request.body ?? undefined,
          },
          this.identifier
        );
        return this.toTwitterResponse(response, request.url.href);
      },
    };

    return new TwitterApi(tokens, { plugins: [plugin] });
  }

  private async toTwitterResponse(
    response: Response,
    href: string
  ): Promise<TwitterResponse<any>> {
    const raw = await response.text();
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    let data: any;
    if (contentType.includes('json')) {
      data = raw ? JSON.parse(raw) : undefined;
    } else if (href.startsWith('https://api.x.com/oauth/')) {
      // OAuth 1.0a request/access-token endpoints answer form-urlencoded.
      data = Object.fromEntries(new URLSearchParams(raw));
    } else {
      data = raw || undefined;
    }

    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return { data, headers };
  }

  private async getClient(accessToken: string, appKey: string, appSecret: string) {
    const [accessTokenSplit, accessSecretSplit] = accessToken.split(':');
    return this.twitterApi({
      appKey,
      appSecret,
      accessToken: accessTokenSplit,
      accessSecret: accessSecretSplit,
    });
  }

  private signOAuth1(
    method: string,
    url: string,
    accessToken: string,
    accessSecret: string,
    appKey: string,
    appSecret: string
  ): string {
    const pct = (s: string) =>
      encodeURIComponent(s)
        .replace(/!/g, '%21')
        .replace(/\*/g, '%2A')
        .replace(/'/g, '%27')
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29');

    const params: Record<string, string> = {
      oauth_consumer_key: appKey,
      oauth_nonce: randomBytes(16).toString('hex'),
      oauth_signature_method: 'HMAC-SHA1',
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_token: accessToken,
      oauth_version: '1.0',
    };

    // OAuth 1.0a signs the request's query parameters together with the oauth_*
    // values. The POST callers have no query string, but GET lookups such as
    // mention() do — omitting them makes X reject the signature.
    const [baseUrl, queryString = ''] = url.split('?');
    const queryParams: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(queryString)) {
      queryParams[key] = value;
    }

    const signatureParams = { ...params, ...queryParams };
    const paramString = Object.keys(signatureParams)
      .sort()
      .map((k) => `${pct(k)}=${pct(signatureParams[k])}`)
      .join('&');

    const baseString = [
      method.toUpperCase(),
      pct(baseUrl),
      pct(paramString),
    ].join('&');

    const signingKey = `${pct(appSecret)}&${pct(accessSecret)}`;
    params.oauth_signature = createHmac('sha1', signingKey)
      .update(baseString)
      .digest('base64');

    return (
      'OAuth ' +
      Object.keys(params)
        .sort()
        .map((k) => `${pct(k)}="${pct(params[k])}"`)
        .join(', ')
    );
  }

  private async uploadMedia(
    client: TwitterApi,
    postDetails: PostDetails<any>[]
  ) {
    return (
      await Promise.all(
        postDetails.flatMap((p) =>
          p?.media?.flatMap(async (m) => {
            // The query string is not part of the filename: a `clip.mp4?x=1`
            // URL must be sniffed (and uploaded) as a video.
            const mediaPath = m.path ? stripUrlQuery(m.path) : '';
            return {
              id: await this.runInConcurrent(
                async () =>
                  client.v2.uploadMedia(
                    hasExtension(m.path, 'mp4')
                      ? Buffer.from(await readOrFetch(m.path))
                      : await sharp(await readOrFetch(m.path), {
                          animated: lookup(mediaPath) === 'image/gif',
                        })
                          .resize({
                            width: 1000,
                          })
                          .gif()
                          .toBuffer(),
                    {
                      media_type: (lookup(mediaPath) || '') as any,
                    }
                  ),
                true
              ),
              postId: p.id,
            };
          })
        )
      )
    ).reduce((acc, val) => {
      if (!val?.id) {
        return acc;
      }

      acc[val.postId] = acc[val.postId] || [];
      acc[val.postId].push(val.id);

      return acc;
    }, {} as Record<string, string[]>);
  }

  async deletePost(
    _id: string,
    accessToken: string,
    postDetails: DeletePostDetails,
    _integration: Integration,
    clientInformation?: ClientInformation
  ) {
    const client = await this.getClient(
      accessToken,
      clientInformation?.client_id || '',
      clientInformation?.client_secret || ''
    );
    return runSocialDelete(() => client.v2.deleteTweet(postDetails.releaseId));
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
      community?: string;
      who_can_reply_post:
        | 'everyone'
        | 'following'
        | 'mentionedUsers'
        | 'subscribers'
        | 'verified';
      made_with_ai?: boolean;
      paid_partnership?: boolean;
    }>[],
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    const [accessTokenSplit, accessSecretSplit] = accessToken.split(':');
    const appKey = clientInformation?.client_id || '';
    const appSecret = clientInformation?.client_secret || '';
    const client = await this.getClient(accessToken, appKey, appSecret);

    const [firstPost] = postDetails;

    // upload media for the first post
    const uploadAll = await this.uploadMedia(client, [firstPost]);

    const media_ids = (uploadAll[firstPost.id] || []).filter((f) => f);

    const tweetUrl = 'https://api.x.com/2/tweets';
    const tweetBody = {
      ...(!firstPost?.settings?.who_can_reply_post ||
      firstPost?.settings?.who_can_reply_post === 'everyone'
        ? {}
        : {
            reply_settings: firstPost?.settings?.who_can_reply_post,
          }),
      ...(firstPost?.settings?.community
        ? {
            share_with_followers: true,
            community_id:
              firstPost?.settings?.community?.split('/').pop() || '',
          }
        : {}),
      text: this.stripLinks()
        ? removeLinks(firstPost.message)
        : firstPost.message,
      ...(media_ids.length ? { media: { media_ids } } : {}),
      ...(firstPost.poll?.options?.length
        ? {
            poll: {
              options: firstPost.poll.options,
              duration_minutes: Math.min(Math.max(firstPost.poll.duration || 24, 5), 10080),
            },
          }
        : {}),
      made_with_ai: !!firstPost?.settings?.made_with_ai,
      paid_partnership: !!firstPost?.settings?.paid_partnership,
    };

    const tweetResponse = await this.fetch(tweetUrl, {
      method: 'POST',
      headers: {
        Authorization: this.signOAuth1(
          'POST',
          tweetUrl,
          accessTokenSplit,
          accessSecretSplit,
          appKey,
          appSecret
        ),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(tweetBody),
    });
    const { data } = (await tweetResponse.json()) as {
      data: { id: string };
    };

    return [
      {
        postId: data.id,
        id: firstPost.id,
        releaseURL: `https://twitter.com/${integration.profile}/status/${data.id}`,
        status: 'posted',
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
      made_with_ai?: boolean;
      paid_partnership?: boolean;
    }>[],
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    const [accessTokenSplit, accessSecretSplit] = accessToken.split(':');
    const appKey = clientInformation?.client_id || '';
    const appSecret = clientInformation?.client_secret || '';
    const client = await this.getClient(accessToken, appKey, appSecret);
    const [commentPost] = postDetails;

    // upload media for the comment
    const uploadAll = await this.uploadMedia(client, [commentPost]);

    const media_ids = (uploadAll[commentPost.id] || []).filter((f) => f);

    const replyToId = lastCommentId || postId;

    const tweetUrl = 'https://api.x.com/2/tweets';
    const tweetBody = {
      text: this.stripLinks()
        ? removeLinks(commentPost.message)
        : commentPost.message,
      ...(media_ids.length ? { media: { media_ids } } : {}),
      reply: { in_reply_to_tweet_id: replyToId },
      made_with_ai: !!commentPost?.settings?.made_with_ai,
      paid_partnership: !!commentPost?.settings?.paid_partnership,
    };

    const tweetResponse = await this.fetch(tweetUrl, {
      method: 'POST',
      headers: {
        Authorization: this.signOAuth1(
          'POST',
          tweetUrl,
          accessTokenSplit,
          accessSecretSplit,
          appKey,
          appSecret
        ),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(tweetBody),
    });
    const { data } = (await tweetResponse.json()) as {
      data: { id: string };
    };

    return [
      {
        postId: data.id,
        id: commentPost.id,
        releaseURL: `https://twitter.com/${integration.profile}/status/${data.id}`,
        status: 'posted',
      },
    ];
  }

  private readonly maxTimelinePageDepth = +(
    process.env.X_ANALYTICS_MAX_PAGE_DEPTH || '10'
  );

  private loadAllTweets = async (
    client: TwitterApi,
    id: string,
    until: string,
    since: string,
    maxPageDepth = this.maxTimelinePageDepth
  ): Promise<{ tweets: TweetV2[]; truncated: boolean }> => {
    const allTweets: TweetV2[] = [];
    let token: string | undefined;
    let pages = 0;
    let hasNextPage = false;

    while (pages < maxPageDepth) {
      const tweets = await client.v2.userTimeline(id, {
        'tweet.fields': ['id', 'created_at'],
        'user.fields': [],
        'poll.fields': [],
        'place.fields': [],
        'media.fields': [],
        exclude: ['replies', 'retweets'],
        start_time: since,
        end_time: until,
        max_results: 100,
        ...(token ? { pagination_token: token } : {}),
      });

      allTweets.push(...(tweets.data?.data ?? []));
      pages++;

      // meta.next_token is the authoritative signal that another timeline
      // page exists; a short page can still carry it.
      const nextToken = tweets.meta?.next_token;
      if (!nextToken) {
        hasNextPage = false;
        break;
      }

      token = nextToken;
      hasNextPage = true;
    }

    const truncated = hasNextPage && pages >= maxPageDepth;
    if (truncated) {
      this.logger.warn(
        `X loadAllTweets reached max page depth (${maxPageDepth}) for user ${id} with another page remaining; aborting the analytics window.`
      );
    }

    return { tweets: allTweets, truncated };
  };

  async listPublishedPosts(
    id: string,
    accessToken: string,
    since: Date,
    limit: number,
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<SocialPublishedPost[]> {
    const client = await this.getClient(
      accessToken,
      clientInformation?.client_id || '',
      clientInformation?.client_secret || ''
    );
    const timeline = await client.v2.userTimeline(id, {
      'tweet.fields': ['created_at', 'text', 'attachments', 'referenced_tweets'],
      expansions: ['attachments.media_keys'],
      'media.fields': ['type', 'url', 'preview_image_url', 'variants', 'alt_text'],
      exclude: ['replies', 'retweets'],
      start_time: since.toISOString(),
      max_results: Math.min(Math.max(limit, 5), 100),
    });
    const response = timeline.data as any;
    const mediaByKey = new Map<string, any>(
      (response?.includes?.media || []).map((media: any) => [media.media_key, media])
    );

    return (response?.data || [])
      .filter((tweet: any) => {
        const publishedAt = dayjs(tweet.created_at);
        const isReplyOrRepost = (tweet.referenced_tweets || []).some((ref: any) =>
          ['replied_to', 'retweeted'].includes(ref.type)
        );
        return (
          tweet.id &&
          publishedAt.isValid() &&
          !publishedAt.isBefore(dayjs(since)) &&
          !isReplyOrRepost
        );
      })
      .slice(0, limit)
      .map((tweet: any) => {
        const media = (tweet.attachments?.media_keys || [])
          .map((key: string) => mediaByKey.get(key))
          .filter(Boolean)
          .map((item: any) => {
            const variants = (item.variants || [])
              .filter((variant: any) => variant.content_type === 'video/mp4' && variant.url)
              .sort((a: any, b: any) => (b.bit_rate || 0) - (a.bit_rate || 0));
            const isVideo = item.type === 'video' || item.type === 'animated_gif';
            const path = isVideo
              ? variants[0]?.url || item.preview_image_url
              : item.url;
            if (!path) return null;
            return {
              type: isVideo ? ('video' as const) : ('image' as const),
              path,
              alt: item.alt_text || undefined,
              thumbnail: isVideo ? item.preview_image_url || undefined : undefined,
            };
          })
          .filter(Boolean);

        return {
          id: tweet.id,
          url: `https://twitter.com/i/web/status/${tweet.id}`,
          text: tweet.text || '',
          publishedAt: dayjs(tweet.created_at).toISOString(),
          media,
        };
      });
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number,
    clientInformation?: ClientInformation
  ): Promise<AnalyticsDataList> {
    if (process.env.DISABLE_X_ANALYTICS) {
      return [];
    }

    const until = dayjs().endOf('day');
    // Start at the beginning of the oldest day. A current-time-of-day `since`
    // would re-emit that day with only the tweets created after the sweep clock
    // and permanently replace the full day with a partial count once it leaves
    // the window.
    const since = dayjs()
      .subtract(date > 100 ? 100 : date, 'day')
      .startOf('day');

    const [accessTokenSplit, accessSecretSplit] = accessToken.split(':');
    const appKey = clientInformation?.client_id || '';
    const appSecret = clientInformation?.client_secret || '';
    const client = this.twitterApi({
      appKey,
      appSecret,
      accessToken: accessTokenSplit,
      accessSecret: accessSecretSplit,
    });

    try {
      const { tweets: loadedTweets, truncated } = await this.loadAllTweets(
        client,
        id,
        until.format('YYYY-MM-DDTHH:mm:ssZ'),
        since.format('YYYY-MM-DDTHH:mm:ssZ')
      );

      if (truncated) {
        // Another page remained at the cap, so unread days would be emitted as
        // false zeroes. Report the window as incomplete so snapshot/backfill
        // callers skip persisting or advancing it.
        return incompleteAnalytics(
          `X timeline for ${id} still had another page at max page depth ${this.maxTimelinePageDepth}`
        );
      }

      const tweets = uniqBy(loadedTweets, (p) => p.id);

      if (tweets.length === 0) {
        // Emit explicit zeroes for every channel flow metric on every day in
        // the window. A re-backfill then overwrites the inflated rows written
        // by older versions instead of leaving them in place.
        return this.emptyAnalyticsWindow(since, until);
      }

      const data = await this.fetchTweetMetrics(
        client,
        tweets.map((p) => p.id)
      );

      // X public_metrics are lifetime totals per tweet, not a window total.
      // Attribute each tweet's current lifetime values to the day it was
      // published so a later sweep replaces that day instead of adding the
      // same lifetime counters again at `until`.
      const createdAtById = new Map(
        tweets.map((tweet) => [tweet.id, tweet.created_at])
      );
      const counters = [
        'impression_count',
        'bookmark_count',
        'like_count',
        'quote_count',
        'reply_count',
        'retweet_count',
      ] as const;
      const dates = this.analyticsWindowDates(since, until);
      const byDate = new Map<string, Record<string, number>>(
        dates.map((date) => [
          date,
          Object.fromEntries(counters.map((key) => [key, 0])),
        ])
      );

      for (const current of data) {
        const createdAt = current.created_at || createdAtById.get(current.id);
        if (!createdAt) continue;

        const date = dayjs(createdAt).format('YYYY-MM-DD');
        const totals =
          byDate.get(date) ||
          Object.fromEntries(counters.map((key) => [key, 0]));
        for (const key of counters) {
          totals[key] += +(current.public_metrics?.[key] || 0);
        }
        byDate.set(date, totals);
      }

      return counters.map((key) => ({
        label: key.replace('_count', '').replace('_', ' ').toUpperCase(),
        data: dates.map((date) => ({
          total: String(byDate.get(date)![key]),
          date,
        })),
      }));
    } catch (err) {
      Logger.warn(`X analytics error: ${(err as Error)?.message || err}`);
    }
    return [];
  }

  /**
   * X's tweet lookup endpoint accepts at most 100 ids per request. Channel
   * analytics can load up to X_ANALYTICS_MAX_PAGE_DEPTH * 100 tweets, so look
   * the metrics up in chunks of 100 and merge them.
   *
   * Requests are awaited in order, and the first failed chunk rejects the
   * whole lookup. analytics() then returns [] and the sync writes nothing,
   * instead of replacing a day's stored rows with partial or zero counts.
   */
  private async fetchTweetMetrics(
    client: TwitterApi,
    ids: string[]
  ): Promise<TweetV2[]> {
    const tweets: TweetV2[] = [];

    for (let offset = 0; offset < ids.length; offset += 100) {
      const response = await client.v2.tweets(ids.slice(offset, offset + 100), {
        'tweet.fields': ['public_metrics', 'created_at'],
      });
      tweets.push(...(response.data || []));
    }

    return tweets;
  }

  private analyticsWindowDates(since: dayjs.Dayjs, until: dayjs.Dayjs): string[] {
    const dates: string[] = [];
    let cursor = since.startOf('day');
    const end = until.startOf('day');
    while (cursor.isBefore(end) || cursor.isSame(end, 'day')) {
      dates.push(cursor.format('YYYY-MM-DD'));
      cursor = cursor.add(1, 'day');
    }
    return dates;
  }

  private emptyAnalyticsWindow(
    since: dayjs.Dayjs,
    until: dayjs.Dayjs
  ): AnalyticsData[] {
    const counters = [
      'impression_count',
      'bookmark_count',
      'like_count',
      'quote_count',
      'reply_count',
      'retweet_count',
    ] as const;
    return counters.map((key) => ({
      label: key.replace('_count', '').replace('_', ' ').toUpperCase(),
      data: this.analyticsWindowDates(since, until).map((date) => ({
        total: '0',
        date,
      })),
    }));
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number,
    clientInformation?: ClientInformation
  ): Promise<AnalyticsData[]> {
    if (process.env.DISABLE_X_ANALYTICS) {
      return [];
    }

    const today = dayjs().format('YYYY-MM-DD');

    const [accessTokenSplit, accessSecretSplit] = accessToken.split(':');
    const appKey = clientInformation?.client_id || '';
    const appSecret = clientInformation?.client_secret || '';
    const client = this.twitterApi({
      appKey,
      appSecret,
      accessToken: accessTokenSplit,
      accessSecret: accessSecretSplit,
    });

    try {
      // Fetch the specific tweet with public metrics
      const tweet = await client.v2.singleTweet(postId, {
        'tweet.fields': ['public_metrics', 'created_at'],
      });

      if (!tweet?.data?.public_metrics) {
        return [];
      }

      const metrics = tweet.data.public_metrics;

      const result: AnalyticsData[] = [];

      if (metrics.impression_count !== undefined) {
        result.push({
          label: 'Impressions',
          data: [{ total: String(metrics.impression_count), date: today }],
        });
      }

      if (metrics.like_count !== undefined) {
        result.push({
          label: 'Likes',
          data: [{ total: String(metrics.like_count), date: today }],
        });
      }

      if (metrics.retweet_count !== undefined) {
        result.push({
          label: 'Retweets',
          data: [{ total: String(metrics.retweet_count), date: today }],
        });
      }

      if (metrics.reply_count !== undefined) {
        result.push({
          label: 'Replies',
          data: [{ total: String(metrics.reply_count), date: today }],
        });
      }

      if (metrics.quote_count !== undefined) {
        result.push({
          label: 'Quotes',
          data: [{ total: String(metrics.quote_count), date: today }],
        });
      }

      if (metrics.bookmark_count !== undefined) {
        result.push({
          label: 'Bookmarks',
          data: [{ total: String(metrics.bookmark_count), date: today }],
        });
      }

      return result;
    } catch (err) {
      Logger.warn(`X post analytics error: ${(err as Error)?.message}`);
    }

    return [];
  }

  override async mention(
    token: string,
    d: { query: string },
    _id?: string,
    integration?: Integration,
    clientInformation?: ClientInformation
  ) {
    const [accessTokenSplit, accessSecretSplit] = token.split(':');
    // Mention search signs as the X app bound to this channel, matching
    // posting; the org's primary app may be a different app (KAN-1556).
    const appKey = clientInformation?.client_id || '';
    const appSecret = clientInformation?.client_secret || '';

    try {
      // Resolve the handle through the shared dispatcher-aware fetch. A
      // twitter-api-v2 client would call node:https directly and ignore the
      // per-channel VPN dispatcher, so mention lookups egressed from the
      // server IP even for VPN-pinned channels.
      const url = `https://api.x.com/2/users/by/username/${encodeURIComponent(
        d.query
      )}?user.fields=username,name,profile_image_url`;
      const response = await this.fetch(url, {
        method: 'GET',
        headers: {
          Authorization: this.signOAuth1(
            'GET',
            url,
            accessTokenSplit,
            accessSecretSplit,
            appKey,
            appSecret
          ),
        },
      });
      const { data } = (await response.json()) as {
        data?: {
          username?: string;
          name?: string;
          profile_image_url?: string;
        };
      };

      if (!data?.username) {
        return [];
      }

      return [
        {
          id: data.username,
          image: data.profile_image_url || '',
          label: data.name || '',
        },
      ];
    } catch (err) {
      Logger.warn(`X mention error: ${(err as Error)?.message || err}`);
    }
    return [];
  }

  mentionFormat(idOrHandle: string, name: string) {
    return `@${idOrHandle}`;
  }

  override get commentsCapabilities() {
    // fetchComments uses v2.search (Recent Search), which only returns posts
    // from the last seven days. Older replies can therefore never be part of a
    // response, so sync must not reconcile deletions from it.
    return { read: true, reply: true, like: true, readWindowDays: 7 };
  }

  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    cursor: string | undefined,
    _integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string }> {
    try {
      const appKey = clientInformation?.client_id || '';
      const appSecret = clientInformation?.client_secret || '';
      const client = await this.getClient(accessToken, appKey, appSecret);

      const result = await client.v2.search(
        `conversation_id:${postId}`,
        {
          'tweet.fields': [
            'author_id',
            'created_at',
            'public_metrics',
            'conversation_id',
            'referenced_tweets',
          ],
          'user.fields': ['username', 'name', 'profile_image_url'],
          expansions: ['author_id'],
          max_results: 100,
          ...(cursor ? { next_token: cursor } : {}),
        }
      );

      const users = (result?.includes?.users || []).reduce(
        (map: Record<string, any>, u: any) => {
          map[u.id] = u;
          return map;
        },
        {} as Record<string, any>
      );

      const comments: SocialCommentDTO[] = (result?.data?.data || []).map((tweet: any) => {
        const user = users[tweet.author_id] || {};
        const repliedToId = tweet.referenced_tweets?.find(
          (ref: any) => ref.type === 'replied_to'
        )?.id;
        return {
          platformCommentId: tweet.id,
          // A reply straight to the post references the post itself as its
          // parent. That is a top-level reply, not a child of a comment, so it
          // must not be nested under the (unrendered) post id.
          parentPlatformCommentId:
            repliedToId && repliedToId !== postId ? repliedToId : undefined,
          author: {
            id: tweet.author_id || '',
            name: user.name || user.username || '',
            username: user.username,
            picture: user.profile_image_url,
            profileUrl: `https://twitter.com/${user.username}`,
          },
          content: tweet.text || '',
          createdAt: tweet.created_at,
          likeCount: tweet.public_metrics?.like_count,
          replyCount: tweet.public_metrics?.reply_count,
          raw: tweet,
        };
      });

      const nextCursor = result?.meta?.next_token || undefined;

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
    _integration: Integration,
    clientInformation?: ClientInformation
  ) {
    const ambiguousMessage =
      'X did not confirm whether the reply was posted. Check the comment on X before trying again.';

    let tweetResponse: Response;
    try {
      const [accessTokenSplit, accessSecretSplit] = accessToken.split(':');
      const appKey = clientInformation?.client_id || '';
      const appSecret = clientInformation?.client_secret || '';

      const tweetUrl = 'https://api.x.com/2/tweets';
      const tweetBody = {
        text: this.stripLinks() ? removeLinks(message) : message,
        reply: { in_reply_to_tweet_id: parentCommentId },
      };

      tweetResponse = await this.fetch(tweetUrl, {
        method: 'POST',
        headers: {
          Authorization: this.signOAuth1('POST', tweetUrl, accessTokenSplit, accessSecretSplit, appKey, appSecret),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(tweetBody),
      });
    } catch (err) {
      this.logger.error(
        `X replyToComment error: ${(err as Error)?.message || 'unknown'}`
      );
      if (
        isRefreshTokenError(err) ||
        err instanceof SocialRateLimitError ||
        err instanceof SocialCommentAmbiguousError
      ) {
        throw err;
      }
      if (err instanceof Error && err.name === 'BadBodyError') {
        const status = (err as { status?: unknown }).status;
        if (typeof status === 'number' && status >= 500) {
          // A 5xx can arrive after X accepted the reply.
          throw new SocialCommentAmbiguousError(
            this.identifier,
            ambiguousMessage,
            status
          );
        }
        // A definite 4xx rejection or a pre-dispatch failure did not create
        // the reply, so keep the provider's own failure intact.
        throw err;
      }
      // A lost response or malformed body may have happened after X accepted
      // the reply.
      throw new SocialCommentAmbiguousError(this.identifier, ambiguousMessage);
    }

    let body: { data?: { id?: string } } | undefined;
    try {
      body = await tweetResponse.json();
    } catch {
      throw new SocialCommentAmbiguousError(this.identifier, ambiguousMessage);
    }

    const platformCommentId =
      typeof body?.data?.id === 'string' ? body.data.id.trim() : '';
    if (!platformCommentId) {
      // The POST may have created the reply but did not return its id.
      throw new SocialCommentAmbiguousError(this.identifier, ambiguousMessage);
    }

    return {
      platformCommentId,
      parentPlatformCommentId: parentCommentId,
      author: {
        id: id,
        name: '',
        username: '',
      },
      content: message,
      createdAt: new Date().toISOString(),
    };
  }

  async likeComment(
    id: string,
    accessToken: string,
    _postId: string,
    commentId: string,
    like: boolean,
    _integration: Integration,
    clientInformation?: ClientInformation
  ) {
    try {
      const appKey = clientInformation?.client_id || '';
      const appSecret = clientInformation?.client_secret || '';
      const client = await this.getClient(accessToken, appKey, appSecret);
      const { data: { id: userId } } = await client.v2.me();

      if (like) {
        await client.v2.like(userId, commentId);
        return { liked: true };
      } else {
        await client.v2.unlike(userId, commentId);
        return { liked: false };
      }
    } catch (err) {
      this.logger.error(
        `X likeComment error: ${(err as Error)?.message || 'unknown'}`
      );
      throw err;
    }
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new XProvider();

export const xSocialModule: __ProviderModule<any, any> = {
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
