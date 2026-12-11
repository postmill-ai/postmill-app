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
import { SocialAbstract } from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { DiscordDto } from '@postmill-ai/provider-kernel';
import { Tool } from '@postmill-ai/provider-kernel';
import { getOrgCredential } from '@postmill-ai/provider-kernel';
import { safeFetch, runSocialDelete } from '@postmill-ai/provider-kernel';
import { Logger } from '@nestjs/common';

import { metadata as providerMetadata } from './metadata';

export const DISCORD_MENTION_MARKER_REGEX = /\[\[\[(@[^\[\]]*)]]]/g;

export class DiscordProvider extends SocialAbstract implements SocialProvider {
  private readonly logger = new Logger(DiscordProvider.name);
  // Bot user ids keyed by the client-information object, which is reused for
  // every page of one sync sweep. This avoids one extra `/users/@me` request
  // per page without retaining the bot token as a long-lived map key.
  private readonly botUserIds = new WeakMap<object, string>();
  override maxConcurrentJob = 5; // Discord has generous rate limits for webhook posting
  identifier = 'discord';
  name = 'Discord';
  isBetweenSteps = false;
  editor = 'markdown' as const;
  scopes = ['identify', 'guilds'];
  maxLength() {
    return 1980;
  }
  dto = DiscordDto;

  // Beginner-friendly setup metadata for the per-tenant "Add channel" form.
  // The default callback URL is computed by the catalog
  // (IntegrationManager.getSocialProviderCatalog) — do NOT hardcode it here.
  // Note: posting itself runs on the bot token (org credential `discord.token`);
  // this descriptor covers the OAuth2 app credentials the connect flow needs.
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'oauth2',
    credentialFields: [
      {
        key: 'clientId',
        label: 'Client ID',
        placeholder: 'e.g. 1234567890123456789',
        help: 'Discord Developer Portal → your application → OAuth2 → Client Information',
      },
      {
        key: 'clientSecret',
        label: 'Client Secret',
        secret: true,
        help: 'Discord Developer Portal → your application → OAuth2 → Client Information (click "Reset Secret" to generate one)',
      },
    ],
    portalUrl: 'https://discord.com/developers/applications',
    portalLabel: 'Discord Developer Portal',
    callbackInstructions:
      'In the Discord Developer Portal → your application → OAuth2 → General, add this URL under Redirects and save your changes.',
    setupSteps: [
      'Open the Discord Developer Portal and create a new application (or pick an existing one).',
      'Under Bot, add a bot to the application — connecting a server installs this bot, and posting uses it.',
      'Under OAuth2 → General, add the Redirect URL shown below and save.',
      'Copy the Client ID and Client Secret from OAuth2 → Client Information into the fields below.',
    ],
  };

  async refreshToken(refreshToken: string, clientInformation?: ClientInformation): Promise<AuthTokenDetails> {
    const clientId = clientInformation?.client_id || '';
    const clientSecret = clientInformation?.client_secret || '';
    const { access_token, expires_in, refresh_token } = await (
      await this.fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        body: new URLSearchParams({
          refresh_token: refreshToken,
          grant_type: 'refresh_token',
        }),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(
            clientId + ':' + clientSecret
          ).toString('base64')}`,
        },
      })
    ).json();

    const { application } = await (
      await this.fetch('https://discord.com/api/oauth2/@me', {
        headers: {
          Authorization: `Bearer ${access_token}`,
        },
      })
    ).json();

    return {
      refreshToken: refresh_token,
      expiresIn: expires_in,
      accessToken: access_token,
      id: '',
      name: application.name,
      picture: '',
      username: '',
    };
  }
  async generateAuthUrl(clientInformation?: ClientInformation) {
    const state = makeOauthState();
    return {
      url: `https://discord.com/oauth2/authorize?client_id=${
        clientInformation?.client_id || ''
      }&permissions=377957124096&response_type=code&redirect_uri=${encodeURIComponent(
        `${process.env.FRONTEND_URL}/integrations/social/discord`
      )}&integration_type=0&scope=bot+identify+guilds&state=${state}`,
      codeVerifier: makeId(10),
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }, clientInformation?: ClientInformation) {
    const clientId = clientInformation?.client_id || '';
    const clientSecret = clientInformation?.client_secret || '';
    const tokenResponse = await (
      await this.fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        body: new URLSearchParams({
          code: params.code,
          grant_type: 'authorization_code',
          redirect_uri: `${process.env.FRONTEND_URL}/integrations/social/discord`,
        }),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(
            clientId + ':' + clientSecret
          ).toString('base64')}`,
        },
      })
    ).json();

    // Fail with the provider's real reason instead of a downstream TypeError
    // (undefined scope.split / guild.id) that logs nothing actionable.
    if (!tokenResponse.access_token) {
      throw new Error(
        `Discord token exchange failed: ${
          tokenResponse.error_description || tokenResponse.error || 'unknown'
        }`
      );
    }
    const { access_token, expires_in, refresh_token, scope, guild } = tokenResponse;

    this.checkScopes(this.scopes, scope.split(' '));

    if (!guild?.id) {
      // `guild` is only present when the bot-scope grant added the bot to a
      // server during THIS authorization. Authorizing without picking a server
      // (or with the bot already in it) leaves the channel without a target.
      throw new Error(
        'No Discord server was selected — authorize again and choose the server the bot should join'
      );
    }

    const { application } = await (
      await this.fetch('https://discord.com/api/oauth2/@me', {
        headers: {
          Authorization: `Bearer ${access_token}`,
        },
      })
    ).json();

    return {
      id: guild.id,
      name: application.name,
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresIn: expires_in,
      picture: `https://cdn.discordapp.com/avatars/${application?.bot?.id}/${application?.bot?.avatar}.png`,
      username: application?.bot?.username,
    };
  }

  @Tool({ description: 'Channels', dataSchema: [] })
  async channels(accessToken: string, params: any, id: string, integration?: Integration) {
    const botToken = integration
      ? getOrgCredential(integration.organizationId, 'discord', 'token') || ''
      : '';
    const list = await (
      await this.fetch(`https://discord.com/api/guilds/${id}/channels`, {
        headers: {
          Authorization: `Bot ${botToken}`,
        },
      })
    ).json();

    return list
      .filter((p: any) => p.type === 0 || p.type === 5 || p.type === 15)
      .map((p: any) => ({
        id: String(p.id),
        name: p.name,
      }));
  }

  async deletePost(
    _id: string,
    _accessToken: string,
    postDetails: DeletePostDetails,
    _integration: Integration,
    clientInformation?: ClientInformation
  ) {
    const channel =
      postDetails.releaseURL?.match(
        /^https:\/\/discord\.com\/channels\/[^/]+\/([^/]+)\/[^/]+$/
      )?.[1] || postDetails.settings?.channel;
    return runSocialDelete(
      () =>
        this.fetch(
          `https://discord.com/api/channels/${channel}/messages/${postDetails.releaseId}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bot ${clientInformation?.token || ''}` },
          }
        ),
      (error: any) => {
        if (error?.status !== 404) return false;
        const body = error?.json ?? error?.body ?? '';
        try {
          return JSON.parse(body).code === 10008;
        } catch {
          return String(body).includes('10008');
        }
      }
    );
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration?: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const channel = firstPost.settings.channel;
    const botToken = clientInformation?.token || '';

    const form = new FormData();
    form.append(
      'payload_json',
      JSON.stringify({
        content: firstPost.message.replace(DISCORD_MENTION_MARKER_REGEX, (match, p1) => {
          return `<${p1}>`;
        }),
        attachments: firstPost.media?.map((p, index) => ({
          id: index,
          description: `Picture ${index}`,
          filename: p.path.split('/').pop(),
        })),
      })
    );

    let index = 0;
    for (const media of firstPost.media || []) {
      const loadMedia = await safeFetch(media.path);

      form.append(
        `files[${index}]`,
        await loadMedia.blob(),
        media.path.split('/').pop()
      );
      index++;
    }

    const data = await (
      await this.fetch(`https://discord.com/api/channels/${channel}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${botToken}`,
        },
        body: form,
      })
    ).json();

    return [
      {
        id: firstPost.id,
        releaseURL: `https://discord.com/channels/${id}/${channel}/${data.id}`,
        postId: data.id,
        status: 'success',
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const channel = firstPost.settings.channel;
    const botToken = clientInformation?.token || '';

    // For Discord, we create a thread from the original message for comments
    // If we don't have a thread yet, create one
    let threadChannel = channel;

    // Create thread if this is the first comment
    if (!lastCommentId) {
      const { id: threadId } = await (
        await this.fetch(
          `https://discord.com/api/channels/${channel}/messages/${postId}/threads`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bot ${botToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              name: 'Thread',
              auto_archive_duration: 1440,
            }),
          }
        )
      ).json();
      threadChannel = threadId;
    }

    const form = new FormData();
    form.append(
      'payload_json',
      JSON.stringify({
        content: firstPost.message.replace(DISCORD_MENTION_MARKER_REGEX, (match, p1) => {
            return `<${p1}>`;
        }),
        attachments: firstPost.media?.map((p, index) => ({
          id: index,
          description: `Picture ${index}`,
          filename: p.path.split('/').pop(),
        })),
      })
    );

    let index = 0;
    for (const media of firstPost.media || []) {
      const loadMedia = await safeFetch(media.path);

      form.append(
        `files[${index}]`,
        await loadMedia.blob(),
        media.path.split('/').pop()
      );
      index++;
    }

    const data = await (
      await this.fetch(
        `https://discord.com/api/channels/${threadChannel}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bot ${botToken}`,
          },
          body: form,
        }
      )
    ).json();

    return [
      {
        id: firstPost.id,
        releaseURL: `https://discord.com/channels/${id}/${threadChannel}/${data.id}`,
        postId: data.id,
        status: 'success',
      },
    ];
  }

  async changeNickname(id: string, accessToken: string, name: string, integration?: Integration) {
    const botToken = integration
      ? getOrgCredential(integration.organizationId, 'discord', 'token') || ''
      : '';
    await (
      await this.fetch(`https://discord.com/api/guilds/${id}/members/@me`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bot ${botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          nick: name,
        }),
      })
    ).json();

    return {
      name,
    };
  }

  override async mention(
    token: string,
    data: { query: string },
    id: string,
    integration: Integration
  ) {
    const botToken = getOrgCredential(integration.organizationId, 'discord', 'token') || '';
    const allRoles = await (
      await this.fetch(`https://discord.com/api/guilds/${id}/roles`, {
        headers: {
          Authorization: `Bot ${botToken}`,
          'Content-Type': 'application/json',
        },
      })
    ).json();

    const matching = allRoles
      .filter((role: any) =>
        role.name.toLowerCase().includes(data.query.toLowerCase())
      )
      .filter((f: any) => f.name !== '@everyone' && f.name !== '@here');

    const list = await (
      await this.fetch(
        `https://discord.com/api/guilds/${id}/members/search?query=${data.query}`,
        {
          headers: {
            Authorization: `Bot ${botToken}`,
            'Content-Type': 'application/json',
          },
        }
      )
    ).json();

    return [
      ...[
        {
          id: String('here'),
          label: 'here',
          image: '',
          doNotCache: true,
        },
        {
          id: String('everyone'),
          label: 'everyone',
          image: '',
          doNotCache: true,
        },
      ].filter((role: any) => {
        return role.label.toLowerCase().includes(data.query.toLowerCase());
      }),
      ...matching.map((p: any) => ({
        id: String('&' + p.id),
        label: p.name.split('@')[1],
        image: '',
        doNotCache: true,
      })),
      ...list.map((p: any) => ({
        id: String(p.user.id),
        label: p.user.global_name || p.user.username,
        image: `https://cdn.discordapp.com/avatars/${p.user.id}/${p.user.avatar}.png`,
      })),
    ];
  }

  mentionFormat(idOrHandle: string, name: string) {
    if (name === '@here' || name === '@everyone') {
      return name;
    }
    return `[[[@${idOrHandle.replace('@', '')}]]]`;
  }

  override get commentsCapabilities() {
    return { read: true, reply: true, like: true };
  }

  // Cursor over two Discord sources: the channel's replies to the post message
  // and the post's thread (where `comment()` posts). `null` marks an exhausted
  // source; a legacy plain message id is treated as `channelBefore`.
  private parseCommentsCursor(cursor?: string): {
    channelBefore?: string | null;
    threadId?: string;
    threadBefore?: string | null;
  } {
    if (!cursor) return {};
    if (!cursor.startsWith('{')) return { channelBefore: cursor };
    try {
      const parsed = JSON.parse(cursor);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return { channelBefore: cursor };
    }
  }

  // Discord stores the guild id as `Integration.internalId`, but messages the
  // bot posts carry the bot's *user* id as author. Ask `/users/@me` with the bot
  // token so sync can tell our own messages apart from customers' (and from
  // other bots in the thread). A lookup failure must not fail comment sync;
  // those messages simply stay unflagged for this sweep.
  private async getBotUserId(
    botToken: string,
    clientInformation?: ClientInformation
  ): Promise<string | undefined> {
    if (!botToken || !clientInformation) return undefined;
    const cached = this.botUserIds.get(clientInformation);
    if (cached) return cached;
    try {
      const me = (await (
        await this.fetch('https://discord.com/api/users/@me', {
          headers: { Authorization: `Bot ${botToken}` },
        })
      ).json()) as any;
      const id = me?.id ? String(me.id) : '';
      if (!id) return undefined;
      this.botUserIds.set(clientInformation, id);
      return id;
    } catch {
      return undefined;
    }
  }

  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    cursor: string | undefined,
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string }> {
    try {
      const botToken = clientInformation?.token || '';
      const headers = { Authorization: `Bot ${botToken}` };
      const limit = 100;
      const pageCursor = this.parseCommentsCursor(cursor);

      // A post's comments can live in two places: replies in the channel that
      // reference the post message, and messages in a thread started from it.
      // Never read the whole channel — unrelated chatter is not a comment.
      let channelMessages: any[] = [];
      if (pageCursor.channelBefore !== null) {
        let url = `https://discord.com/api/channels/${id}/messages?limit=${limit}`;
        if (pageCursor.channelBefore) {
          url += `&before=${pageCursor.channelBefore}`;
        }
        channelMessages = ((await (await this.fetch(url, { headers })).json()) || []) as any[];
      }

      let threadId = pageCursor.threadId;
      if (!cursor) {
        // The message object carries a `thread` stub when a thread was started
        // from it (discord.js does this too). A deleted post has no replies.
        try {
          const postMessage = (await (
            await this.fetch(
              `https://discord.com/api/channels/${id}/messages/${postId}`,
              { headers }
            )
          ).json()) as any;
          threadId = postMessage?.thread?.id;
        } catch {
          threadId = undefined;
        }
      }

      let threadMessages: any[] = [];
      if (threadId && pageCursor.threadBefore !== null) {
        let url = `https://discord.com/api/channels/${threadId}/messages?limit=${limit}`;
        if (pageCursor.threadBefore) {
          url += `&before=${pageCursor.threadBefore}`;
        }
        threadMessages = ((await (await this.fetch(url, { headers })).json()) || []) as any[];
      }

      // Only replies count as comments. Pin notices and thread-created system
      // messages also carry a message_reference but are not replies; forwards
      // (`message_reference.type === 1`) are not replies either.
      const isUserMessage = (msg: any) =>
        msg?.type == null || msg.type === 0 || msg.type === 19;
      const replies = channelMessages.filter(
        (msg: any) =>
          isUserMessage(msg) &&
          msg.message_reference?.type !== 1 &&
          msg.message_reference?.message_id === String(postId)
      );
      const threadComments = threadMessages.filter(isUserMessage);

      // Only look up the bot identity when a candidate message was authored by
      // a bot at all: human-only syncs (the common case) make no extra request.
      const hasBotMessage = [...replies, ...threadComments].some(
        (msg: any) => msg.author?.bot === true
      );
      const botUserId = hasBotMessage
        ? await this.getBotUserId(botToken, clientInformation)
        : undefined;

      const toComment = (msg: any): SocialCommentDTO => ({
        platformCommentId: msg.id,
        // Thread messages need not reference the post directly; their root is
        // the post message (same convention as Telegram).
        parentPlatformCommentId:
          msg.message_reference?.message_id || String(postId),
        author: {
          id: msg.author?.id || '',
          name: msg.author?.global_name || msg.author?.username || '',
          username: msg.author?.username,
          picture: msg.author?.avatar
            ? `https://cdn.discordapp.com/avatars/${msg.author.id}/${msg.author.avatar}.png`
            : undefined,
        },
        content: msg.content || '',
        createdAt: msg.timestamp,
        likeCount: msg.reactions?.reduce((sum: number, r: any) => sum + (r.count || 0), 0) || 0,
        // Both `author.bot` and the id from `/users/@me` must agree: another
        // bot's message in the thread is still an incoming comment.
        isOwn:
          botUserId && msg.author?.bot === true && String(msg.author?.id) === botUserId
            ? true
            : undefined,
        raw: msg,
      });

      const byId = new Map<string, SocialCommentDTO>();
      for (const msg of [...replies, ...threadComments]) {
        if (msg?.id) byId.set(msg.id, toComment(msg));
      }
      const comments = [...byId.values()];

      const channelExhausted = channelMessages.length < limit;
      const threadExhausted = !threadId || threadMessages.length < limit;
      const nextCursor =
        channelExhausted && threadExhausted
          ? undefined
          : JSON.stringify({
              channelBefore: channelExhausted
                ? null
                : channelMessages[channelMessages.length - 1]?.id ?? null,
              threadId,
              threadBefore: threadExhausted
                ? null
                : threadMessages[threadMessages.length - 1]?.id ?? null,
            });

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
    clientInformation?: ClientInformation
  ): Promise<SocialCommentDTO> {
    const botToken = clientInformation?.token || '';
    const channel = id;
    const response = await this.fetch(
      `https://discord.com/api/channels/${channel}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bot ${botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: message,
          message_reference: { message_id: parentCommentId },
        }),
      }
    );
    const data = await response.json() as any;

    return {
      platformCommentId: data.id,
      parentPlatformCommentId: parentCommentId,
      author: {
        id: integration.internalId,
        name: integration.name,
        username: integration.profile,
        picture: integration.picture,
      },
      content: message,
      createdAt: new Date().toISOString(),
      raw: data,
    };
  }

  async likeComment(
    id: string,
    accessToken: string,
    postId: string,
    commentId: string,
    like: boolean,
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<{ liked: boolean; likeCount?: number }> {
    try {
      const channel = id;
      const botToken = clientInformation?.token || '';
      const emoji = '👍';
      const url = `https://discord.com/api/channels/${channel}/messages/${commentId}/reactions/${encodeURIComponent(emoji)}/@me`;
      const headers = { Authorization: `Bot ${botToken}` };
      if (like) {
        await this.fetch(url, { method: 'PUT', headers });
      } else {
        await this.fetch(url, { method: 'DELETE', headers });
      }
      return { liked: like };
    } catch (err) {
      return { liked: like };
    }
  }

  // Channel-level analytics: guild member counts via the bot token. `id` is the
  // guild id (internalId) and the bot token rides on clientInformation.token
  // (same as post()). Discord messages carry no per-post view metric, so there
  // is no postAnalytics().
  async analytics(
    id: string,
    accessToken: string,
    date: number,
    clientInformation?: ClientInformation
  ): Promise<AnalyticsData[]> {
    try {
      const botToken = clientInformation?.token || '';
      const guild = (await (
        await this.fetch(
          `https://discord.com/api/guilds/${id}?with_counts=true`,
          {
            headers: {
              Authorization: `Bot ${botToken}`,
            },
          }
        )
      ).json()) as any;

      const today = dayjs().format('YYYY-MM-DD');
      const result: AnalyticsData[] = [];
      const push = (label: string, value: unknown) => {
        if (value !== undefined && value !== null) {
          result.push({ label, data: [{ total: String(value), date: today }] });
        }
      };

      push('Members', guild?.approximate_member_count);

      return result;
    } catch (err) {
      this.logger.warn('Discord analytics failed');
      return [];
    }
  }

  override handleErrors(
    body: string
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (body.includes('50001')) {
      return {
        type: 'bad-body',
        value: "Bot doesn't have access to this channel",
      };
    }

    if (body.includes('50013')) {
      return {
        type: 'bad-body',
        value: 'Bot lacks permission to send messages in this channel',
      };
    }

    if (body.includes('10003')) {
      return {
        type: 'bad-body',
        value: 'Channel no longer exists',
      };
    }

    if (body.includes('40005')) {
      return {
        type: 'bad-body',
        value: "Attachment exceeds Discord's size limit",
      };
    }

    if (body.includes('20028')) {
      return {
        type: 'retry',
        value: 'Rate limited by Discord',
      };
    }

    return undefined;
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new DiscordProvider();

export const discordSocialModule: __ProviderModule<any, any> = {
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
