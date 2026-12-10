import {
  AuthTokenDetails,
  ChannelSetupDescriptor,
  ClientInformation,
  DeletePostDetails,
  PostDetails,
  PostResponse,
  SocialCommentDTO,
  SocialProvider,
} from '@postmill-ai/provider-kernel';
import { makeId, makeOauthState, NotEnoughScopes, SocialNotFoundError } from '@postmill-ai/provider-kernel';
import { SocialAbstract } from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { SlackDto } from '@postmill-ai/provider-kernel';
import { Tool, runSocialDelete } from '@postmill-ai/provider-kernel';

import { metadata as providerMetadata } from './metadata';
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
    const { access_token, team, bot_user_id, scope } = await (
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

    this.checkScopes(this.scopes, scope.split(','));

    const { user } = await (
      await this.fetch(`https://slack.com/api/users.info?user=${bot_user_id}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${access_token}`,
        },
      })
    ).json();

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
    const list = await (
      await this.fetch(
        `https://slack.com/api/conversations.list?types=public_channel,private_channel`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        }
      )
    ).json();

    return list.channels.map((p: any) => ({
      id: p.id,
      name: p.name,
    }));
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
        throw new Error('Slack deletion failed');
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
    const { ts, channel: responseChannel } = await (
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

    // Get permalink for the message
    const { permalink } = await (
      await this.fetch(
        `https://slack.com/api/chat.getPermalink?channel=${responseChannel}&message_ts=${ts}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        }
      )
    ).json();

    return [
      {
        id: firstPost.id,
        postId: ts,
        releaseURL: permalink || '',
        status: 'posted',
        settings: { ...firstPost.settings, channel: responseChannel },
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
    const { ts, channel: responseChannel } = await (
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

    // Get permalink for the comment
    const { permalink } = await (
      await this.fetch(
        `https://slack.com/api/chat.getPermalink?channel=${responseChannel}&message_ts=${ts}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        }
      )
    ).json();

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
          parentPlatformCommentId: postId,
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
    try {
      const channel = postSettings?.channel;
      if (!channel) {
        throw new Error('Slack conversation id is missing from the stored post settings');
      }
      const response = await this.fetch(`https://slack.com/api/chat.postMessage`, {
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
      const json = await response.json() as any;
      if (json?.error === 'missing_scope') {
        throw new NotEnoughScopes(
          'Slack needs channels:history and groups:history. Reconnect Slack and grant the new scopes.'
        );
      }

      return {
        platformCommentId: json.ts || '',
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
    } catch (err) {
      if (err instanceof NotEnoughScopes) {
        throw err;
      }
      return {
        platformCommentId: '',
        parentPlatformCommentId: parentCommentId,
        author: {
          id: integration?.internalId || '',
          name: integration?.name || '',
        },
        content: message,
        createdAt: new Date().toISOString(),
      };
    }
  }

  async likeComment(
    id: string,
    accessToken: string,
    postId: string,
    commentId: string,
    like: boolean,
    integration: Integration
  ): Promise<{ liked: boolean; likeCount?: number }> {
    // Platform does not support native comment likes
    return { liked: like };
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
