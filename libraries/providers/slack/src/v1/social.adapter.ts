import {
  AuthTokenDetails,
  BadBody,
  ChannelSetupDescriptor,
  ClientInformation,
  DeletePostDetails,
  PostDetails,
  PostResponse,
  RefreshToken,
  SocialCommentDTO,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import {
  isRefreshTokenError,
  makeId,
  makeOauthState,
  NotEnoughScopes,
  SocialCommentAmbiguousError,
  SocialNotFoundError,
  SocialRateLimitError,
} from '@postmill-ai/provider-kernel';
import { SocialAbstract } from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { SlackDto } from '@postmill-ai/provider-kernel';
import { Tool, runSocialDelete } from '@postmill-ai/provider-kernel';
import { Logger } from '@nestjs/common';

import { metadata as providerMetadata } from './metadata';

// Slack reports these as HTTP 200 with `ok: false`, so SocialAbstract.fetch
// never sees them as auth failures. Nothing was posted in either case.
const SLACK_AUTH_ERRORS = [
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'token_expired',
  'account_inactive',
];
const SLACK_RATE_LIMIT_ERRORS = ['ratelimited', 'rate_limited'];
// Slack returns 100 conversations per page; this is a hard stop so a
// pathological cursor chain can never loop forever.
const SLACK_CHANNELS_MAX_PAGES = 100;

export class SlackProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3; // Slack has moderate API limits
  identifier = 'slack';
  name = 'Slack';
  isBetweenSteps = false;
  editor = 'normal' as const;
  scopes = [
    'channels:read',
    'channels:history',
    'chat:write',
    'users:read',
    'groups:read',
    'groups:history',
    'channels:join',
    'chat:write.customize',
  ];
  dto = SlackDto;
  private readonly logger = new Logger(SlackProvider.name);

  // Beginner-friendly setup metadata for the per-tenant "Add channel" form.
  // The default callback URL is computed by the catalog
  // (IntegrationManager.getSocialProviderCatalog) — do NOT hardcode it here.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'oauth2',
    credentialFields: [
      {
        key: 'clientId',
        label: 'Client ID',
        placeholder: 'e.g. 1234567890.123456789012',
        help: 'Slack API → your app → Basic Information → App Credentials',
      },
      {
        key: 'clientSecret',
        label: 'Client Secret',
        secret: true,
        help: 'Slack API → your app → Basic Information → App Credentials',
      },
    ],
    portalUrl: 'https://api.slack.com/apps',
    portalLabel: 'Slack API: Your Apps',
    callbackInstructions:
      'In your Slack app → OAuth & Permissions → Redirect URLs, click "Add New Redirect URL", paste this callback URL, and save.',
    setupSteps: [
      'Open the Slack API portal and click "Create New App" → "From scratch" (or pick an existing app).',
      'Under OAuth & Permissions → Redirect URLs, add the callback URL shown below and save.',
      'Under OAuth & Permissions → Scopes → Bot Token Scopes, add: channels:read, channels:history, chat:write, users:read, groups:read, groups:history, channels:join, chat:write.customize.',
      'Copy the Client ID and Client Secret from Basic Information → App Credentials into the fields below.',
    ],
  };

  maxLength() {
    return 400000;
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

  private _assertSlackOk(
    json: { ok?: boolean; error?: string } | undefined,
    action: string,
    options?: { definiteStatus?: number; rateLimitError?: boolean }
  ): void {
    // Slack reports API-level failures as HTTP 200 with `ok: false`, so
    // SocialAbstract.fetch never classifies them. Treating those as success
    // leaves a post marked PUBLISHED with no release id. Nothing was posted in
    // any of these branches, so a retried rate-limit attempt cannot double-post.
    if (json?.ok !== false) {
      return;
    }
    const code = json.error || 'unknown_error';
    const message = `Slack ${action} failed: ${code}`;
    const detail = JSON.stringify({ error: code });
    if (SLACK_AUTH_ERRORS.includes(code)) {
      // The publish pipeline refreshes the token, or flags the channel for
      // reconnect when the refresh fails.
      throw new RefreshToken('slack', detail, {} as BodyInit, message);
    }
    if (SLACK_RATE_LIMIT_ERRORS.includes(code)) {
      if (options?.rateLimitError) {
        throw new SocialRateLimitError('slack', 429, message);
      }
      // Retryable. A plain Error counts toward the circuit breaker in
      // PostActivity.postSocial.
      throw new Error(message);
    }
    // Permanent rejection: non-retriable and must not trip the breaker.
    throw new BadBody(
      'slack',
      detail,
      {} as BodyInit,
      message,
      options?.definiteStatus
    );
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    return {
      refreshToken: '',
      expiresIn: 1000000,
      accessToken: '',
      id: '',
      name: '',
      picture: '',
      username: '',
    };
  }
  async generateAuthUrl(clientInformation?: ClientInformation) {
    const state = makeOauthState();

    return {
      url: `https://slack.com/oauth/v2/authorize?client_id=${
        clientInformation?.client_id || ''
      }&redirect_uri=${encodeURIComponent(
        this._buildRedirectUri('/integrations/social/slack')
      )}&scope=${this.scopes.join(',')}&state=${state}`,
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
    const tokenResponse = await (
      await this.fetch(`https://slack.com/api/oauth.v2.access`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: clientInformation?.client_id || '',
          client_secret: clientInformation?.client_secret || '',
          code: params.code,
          redirect_uri: `${this._buildRedirectUri('/integrations/social/slack')}${
            params.refresh ? `?refresh=${params.refresh}` : ''
          }`,
        }),
      })
    ).json();

    // Slack returns HTTP 200 with `ok: false` for a rejected or expired code.
    // Return a user-facing reason instead of crashing on `scope.split`.
    if (
      tokenResponse?.ok === false ||
      !tokenResponse?.access_token ||
      !tokenResponse?.team?.id ||
      !tokenResponse?.bot_user_id
    ) {
      return `Slack authorization failed: ${
        tokenResponse?.error || 'invalid_response'
      }`;
    }

    const { access_token, team, bot_user_id, scope } = tokenResponse;

    this.checkScopes(this.scopes, (scope || '').split(','));

    const userResponse = await (
      await this.fetch(`https://slack.com/api/users.info?user=${bot_user_id}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${access_token}`,
        },
      })
    ).json();

    if (userResponse?.ok === false || !userResponse?.user) {
      return `Slack authorization failed: ${
        userResponse?.error || 'user_lookup_failed'
      }`;
    }

    const { user } = userResponse;

    return {
      id: team.id,
      name: user.real_name,
      accessToken: access_token,
      refreshToken: 'null',
      expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
      picture: user?.profile?.image_original || '',
      username: user.name,
    };
  }

  @Tool({
    description: 'Get list of channels',
    dataSchema: [],
  })
  async channels(accessToken: string, params: any, id: string) {
    const channels: { id: string; name: string }[] = [];
    let cursor: string | undefined;
    let page = 0;

    do {
      let url = `https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=100`;
      if (cursor) {
        url += `&cursor=${encodeURIComponent(cursor)}`;
      }

      const list = await (
        await this.fetch(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        })
      ).json();

      this._assertSlackOk(list, 'channels');

      for (const channel of list.channels || []) {
        channels.push({
          id: channel.id,
          name: channel.name,
        });
      }

      cursor = list.response_metadata?.next_cursor || undefined;
      page++;
    } while (cursor && page < SLACK_CHANNELS_MAX_PAGES);

    return channels;
  }

  async deletePost(
    _id: string,
    accessToken: string,
    postDetails: DeletePostDetails
  ) {
    return runSocialDelete(async () => {
      const response = await this.fetch('https://slack.com/api/chat.delete', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          channel: postDetails.settings?.channel,
          ts: postDetails.releaseId,
        }),
      });
      const result = await response.json();
      if (!result.ok) {
        if (result.error === 'message_not_found') {
          throw new SocialNotFoundError('Slack message not found');
        }
        const code = result.error || 'unknown_error';
        const message = `Slack deletion failed: ${code}`;
        const detail = JSON.stringify({ error: code });
        if (SLACK_RATE_LIMIT_ERRORS.includes(code)) {
          // Deletion runs inside the request, so nothing retries a plain Error.
          // A 429 BadBody is reported as rate_limited ("retry later"), the same
          // result as an HTTP 429 from SocialAbstract.fetch.
          throw new BadBody(
            'slack',
            detail,
            {} as BodyInit,
            message,
            429
          );
        }
        // Reuse the publish/comment classification so an auth failure gets the
        // same refresh + reconnect_required outcome everywhere in the provider.
        this._assertSlackOk({ ok: false, error: code }, 'deletion');
      }
    });
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const channel = firstPost.settings.channel;

    // Join the channel first
    await this.fetch(`https://slack.com/api/conversations.join`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        channel,
      }),
    });

    // Post the main message
    const posted = await (
      await this.fetch(`https://slack.com/api/chat.postMessage`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          channel,
          username: integration.name,
          icon_url: integration.picture,
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: firstPost.message,
              },
            },
            ...(firstPost.media?.length
              ? firstPost.media.map((m) => ({
                  type: 'image',
                  image_url: m.path,
                  alt_text: '',
                }))
              : []),
          ],
        }),
      })
    ).json();
    this._assertSlackOk(posted, 'post');
    const { ts, channel: responseChannel } = posted;

    // Get permalink for the message. The message is already posted, so this
    // lookup is best-effort: a failure must not escape as a retriable error
    // (Inngest would re-run chat.postMessage and duplicate the message).
    let permalink = '';
    try {
      ({ permalink } = await (
        await this.fetch(
          `https://slack.com/api/chat.getPermalink?channel=${responseChannel}&message_ts=${ts}`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          }
        )
      ).json());
    } catch {
      // Do not log the raw error: a transport timeout includes the request URL.
      this.logger.warn(
        'Slack posted a message, but its permalink could not be read'
      );
      permalink = '';
    }

    return [
      {
        id: firstPost.id,
        postId: ts,
        releaseURL: permalink || '',
        status: 'posted',
        settings: { ...firstPost.settings, channel: responseChannel || channel },
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const channel = commentPost.settings.channel;
    const threadTs = lastCommentId || postId;

    // Post the threaded reply
    const posted = await (
      await this.fetch(`https://slack.com/api/chat.postMessage`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          channel,
          username: integration.name,
          icon_url: integration.picture,
          thread_ts: threadTs,
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: commentPost.message,
              },
            },
            ...(commentPost.media?.length
              ? commentPost.media.map((m) => ({
                  type: 'image',
                  image_url: m.path,
                  alt_text: '',
                }))
              : []),
          ],
        }),
      })
    ).json();
    this._assertSlackOk(posted, 'comment');
    const { ts, channel: responseChannel } = posted;

    // Get permalink for the comment. The reply is already posted, so this
    // lookup is best-effort and must not become a retriable error.
    let permalink = '';
    try {
      ({ permalink } = await (
        await this.fetch(
          `https://slack.com/api/chat.getPermalink?channel=${responseChannel}&message_ts=${ts}`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          }
        )
      ).json());
    } catch {
      // Do not log the raw error: a transport timeout includes the request URL.
      this.logger.warn(
        'Slack posted a reply, but its permalink could not be read'
      );
      permalink = '';
    }

    return [
      {
        id: commentPost.id,
        postId: ts,
        releaseURL: permalink || '',
        status: 'posted',
      },
    ];
  }

  override get commentsCapabilities() {
    return { read: true, reply: true, like: false };
  }

  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    cursor: string | undefined,
    integration: Integration,
    _clientInformation?: ClientInformation,
    postSettings?: { channel?: string }
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string }> {
    try {
      const channel = postSettings?.channel;
      if (!channel) {
        throw new Error('Slack conversation id is missing from the stored post settings');
      }
      let url = `https://slack.com/api/conversations.replies?channel=${channel}&ts=${postId}&limit=100`;
      if (cursor) {
        url += `&cursor=${cursor}`;
      }

      const response = await this.fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      });
      const json = await response.json() as any;
      if (json?.error === 'missing_scope') {
        throw new NotEnoughScopes(
          'Slack needs channels:history and groups:history. Reconnect Slack and grant the new scopes.'
        );
      }
      if (json?.ok === false) {
        throw new Error('Slack comment fetch failed');
      }
      const messages = json?.messages || [];

      // `conversations.replies` returns the whole thread for any message in it,
      // including the root and sibling replies. Slack threads are flat, so a
      // message belongs to the polled post only when its `thread_ts` points at
      // that post; this also drops the root when the polled id is a reply.
      const comments: SocialCommentDTO[] = messages
        .filter((m: any) => m.ts !== postId && m.thread_ts === postId)
        .map((msg: any) => ({
          platformCommentId: msg.ts,
          // Slack threads are flat: every message here replies to the post, and
          // replies to a reply still hang off the same thread root. A direct
          // reply has no parent comment, so leave this unset — otherwise the
          // thread view files it under the post id, which is never rendered.
          parentPlatformCommentId: undefined,
          author: {
            id: msg.user || msg.bot_id || '',
            name: msg.username || msg.bot_id || '',
            username: msg.username,
          },
          content: msg.text || '',
          createdAt: new Date(parseFloat(msg.ts) * 1000).toISOString(),
          raw: msg,
        }));

      const nextCursor = json?.response_metadata?.next_cursor;
      return { comments, nextCursor };
    } catch (err) {
      throw err;
    }
  }

  async replyToComment(
    id: string,
    accessToken: string,
    postId: string,
    parentCommentId: string,
    message: string,
    integration: Integration,
    _clientInformation?: ClientInformation,
    postSettings?: { channel?: string }
  ): Promise<SocialCommentDTO> {
    const channel = postSettings?.channel;
    if (!channel) {
      throw new BadBody(
        'slack',
        '{}',
        {} as BodyInit,
        'Slack conversation id is missing from the stored post settings',
        400
      );
    }
    const ambiguousMessage =
      'Slack did not confirm whether the reply was posted. Check the comment on Slack before trying again.';

    let response: Response;
    try {
      response = await this.fetch(`https://slack.com/api/chat.postMessage`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          channel,
          thread_ts: parentCommentId,
          text: message,
          username: integration.name,
          icon_url: integration.picture,
        }),
      });
    } catch (err) {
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
          throw new SocialCommentAmbiguousError(
            this.identifier,
            ambiguousMessage,
            status
          );
        }
        throw err;
      }
      throw new SocialCommentAmbiguousError(this.identifier, ambiguousMessage);
    }

    let json: any;
    try {
      json = await response.json();
    } catch {
      throw new SocialCommentAmbiguousError(this.identifier, ambiguousMessage);
    }

    // Slack API failures arrive as HTTP 200 with `ok: false`. A permanent
    // rejection is a definite pre-write failure (4xx BadBody so the reply
    // idempotency claim is released); rate limiting is retriable; auth failures
    // need a reconnect.
    this._assertSlackOk(json, 'reply', {
      definiteStatus: 400,
      rateLimitError: true,
    });

    const ts = typeof json?.ts === 'string' ? json.ts.trim() : '';
    if (!ts) {
      throw new SocialCommentAmbiguousError(this.identifier, ambiguousMessage);
    }

    return {
      platformCommentId: ts,
      parentPlatformCommentId: parentCommentId,
      author: {
        id: integration.internalId,
        name: integration.name,
        username: integration.profile,
        picture: integration.picture,
      },
      content: message,
      createdAt: new Date().toISOString(),
    };
  }

  async changeProfilePicture(id: string, accessToken: string, url: string) {
    return {
      url,
    };
  }

  async changeNickname(id: string, accessToken: string, name: string) {
    return {
      name,
    };
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new SlackProvider();

export const slackSocialModule: __ProviderModule<any, any> = {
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
