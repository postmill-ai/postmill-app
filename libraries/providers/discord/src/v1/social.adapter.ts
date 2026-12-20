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
import { safeFetch, runSocialDelete } from '@postmill-ai/provider-kernel';
import { stripUrlQuery } from '@postmill-ai/helpers/utils/has.extension';
import { Logger } from '@nestjs/common';

import { metadata as providerMetadata } from './metadata';

export const DISCORD_MENTION_MARKER_REGEX = /\[\[\[(@[^\[\]]*)]]]/g;

// Discord returns this when a message already has a thread. A thread started
// from a message shares the message's id (and no message can have two), so the
// post id is a valid channel for the existing thread.
const DISCORD_THREAD_ALREADY_EXISTS = 160004;

function isThreadAlreadyExistsError(error: unknown): boolean {
  const body = (error as { json?: unknown } | null)?.json;
  if (typeof body !== 'string') {
    return false;
  }

  try {
    return JSON.parse(body)?.code === DISCORD_THREAD_ALREADY_EXISTS;
  } catch {
    return false;
  }
}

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
  async channels(
    accessToken: string,
    params: any,
    id: string,
    integration?: Integration,
    clientInformation?: ClientInformation
  ) {
    // Resolve the bot token from the channel's bound config, exactly like
    // posting does. Orgs can have several named Discord apps; the primary one
    // is not necessarily the bot installed in this guild.
    const botToken = clientInformation?.token || '';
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
          filename: stripUrlQuery(p.path).split('/').pop(),
        })),
      })
    );

    let index = 0;
    for (const media of firstPost.media || []) {
      const loadMedia = await safeFetch(media.path);

      form.append(
        `files[${index}]`,
        await loadMedia.blob(),
        stripUrlQuery(media.path).split('/').pop()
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

    // For Discord, we create a thread from the original message for comments.
    // Every follow-up must land in that same thread: the first comment creates
    // it, and later ones reuse it. A thread started from a message has the same
    // id as that message, so `postId` is the thread channel on follow-ups.
    let threadChannel = postId;

    // Create thread if this is the first comment
    if (!lastCommentId) {
      try {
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
        threadChannel = threadId || postId;
      } catch (err) {
        // A retried first comment (or a post that already has a follow-up
        // thread) hits 160004. Post the comment into the existing thread
        // instead of failing — its channel id is the post message id.
        if (!isThreadAlreadyExistsError(err)) {
          throw err;
        }
        threadChannel = postId;
      }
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
          filename: stripUrlQuery(p.path).split('/').pop(),
        })),
      })
    );

    let index = 0;
    for (const media of firstPost.media || []) {
      const loadMedia = await safeFetch(media.path);

      form.append(
        `files[${index}]`,
        await loadMedia.blob(),
        stripUrlQuery(media.path).split('/').pop()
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

  async changeNickname(
    id: string,
    accessToken: string,
    name: string,
    integration?: Integration,
    clientInformation?: ClientInformation
  ) {
    // Rename the bot bound to this channel, not the org's primary Discord app.
    const botToken = clientInformation?.token || '';
    const response = await this.fetch(
      `https://discord.com/api/guilds/${id}/members/@me`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bot ${botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          nick: name,
        }),
      }
    );

    // Discord documents both 200 OK (updated guild member JSON) and 204 No
    // Content as success. SocialAbstract.fetch already rejects non-2xx
    // responses, but keep a defensive 2xx guard so a failed rename can never
    // be reported as success. Consume the 200 body without parsing it.
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `Discord nickname update failed with HTTP ${response.status}`
      );
    }
    if (response.status !== 204 && typeof response.text === 'function') {
      await response.text().catch(() => undefined);
    }

    return {
      name,
    };
  }

  override async mention(
    token: string,
    data: { query: string },
    id: string,
    integration: Integration,
    clientInformation?: ClientInformation
  ) {
    // Role/member search must run as the bot bound to this channel, matching
    // posting; the org's primary app may not even be in the guild.
    const botToken = clientInformation?.token || '';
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

  // Cap per-call source pages. The comments service makes at most five calls
  // per sync; a call that cannot find a comment inside this cap throws so the
  // service skips reconciliation instead of deleting rows it never read.
  private static readonly MAX_PAGES_PER_CALL = 5;

  // Discord snowflakes encode creation time, so compare them numerically:
  // string comparison is wrong once ids differ in length. Non-snowflake
  // fixtures have no order and return `null`.
  private compareSnowflakes(a: unknown, b: unknown): number | null {
    try {
      const left = BigInt(String(a));
      const right = BigInt(String(b));
      return left < right ? -1 : left > right ? 1 : 0;
    } catch {
      return null;
    }
  }

  // User-authored messages only: DEFAULT (0) and REPLY (19). Pin notices,
  // thread-created/starter system messages and other system types are not
  // comments. Forwards are excluded by their `message_reference.type` (1).
  private isUserMessage(msg: any): boolean {
    return msg?.type == null || msg.type === 0 || msg.type === 19;
  }

  private toComment(msg: any, postId: string): SocialCommentDTO {
    return {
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
      likeCount:
        msg.reactions?.reduce((sum: number, r: any) => sum + (r.count || 0), 0) || 0,
      raw: msg,
    };
  }

  // A deleted post (Unknown Message / 404) has no replies, but any other
  // failure means the sweep is incomplete and must reach the sync service.
  private isUnknownMessageError(err: any): boolean {
    if (err?.status === 404) return true;
    const body = typeof err?.json === 'string' ? err.json : '';
    return body.includes('10008') || body.includes('Unknown Message');
  }

  // Cursor over two Discord sources: the channel replies that follow the post
  // message and the post's thread (where `comment()` posts). `null` marks an
  // exhausted source; `keptCommentIds` lets a reply to an earlier comment be
  // linked on a later page. A legacy plain message id is a channel cursor.
  private parseCommentsCursor(cursor?: string): {
    channelAfter?: string | null;
    keptCommentIds?: string[];
    threadId?: string | null;
    threadBefore?: string | null;
  } {
    if (!cursor) return {};
    if (!cursor.startsWith('{')) return { channelAfter: cursor };
    try {
      const parsed = JSON.parse(cursor);
      if (!parsed || typeof parsed !== 'object') return { channelAfter: cursor };
      const result: {
        channelAfter?: string | null;
        keptCommentIds?: string[];
        threadId?: string | null;
        threadBefore?: string | null;
      } = {};
      if (parsed.channelAfter === null || typeof parsed.channelAfter === 'string') {
        result.channelAfter = parsed.channelAfter;
      }
      if (Array.isArray(parsed.keptCommentIds)) {
        result.keptCommentIds = parsed.keptCommentIds.filter(
          (id: unknown): id is string => typeof id === 'string'
        );
      }
      if (parsed.threadId === null || typeof parsed.threadId === 'string') {
        result.threadId = parsed.threadId;
      }
      if (parsed.threadBefore === null || typeof parsed.threadBefore === 'string') {
        result.threadBefore = parsed.threadBefore;
      }
      return result;
    } catch {
      return { channelAfter: cursor };
    }
  }

  // Discord stores the guild id as `Integration.internalId`, but messages the
  // bot posts carry the bot's *user* id as author. Ask `/users/@me` with the bot
  // token so sync can tell our own messages apart from customers' (and from
  // other bots in the thread). A failed lookup throws: returning the page
  // unflagged would import the bot's own replies as incoming comments, fire
  // `comment.new` and AI-classify them before a later sweep could correct it.
  private async getBotUserId(
    botToken: string,
    clientInformation?: ClientInformation
  ): Promise<string> {
    const cached = clientInformation && this.botUserIds.get(clientInformation);
    if (cached) return cached;
    const me = (await (
      await this.fetch('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bot ${botToken}` },
      })
    ).json()) as any;
    const id = me?.id ? String(me.id) : '';
    if (!id) throw new Error('Discord returned no bot user id');
    if (clientInformation) this.botUserIds.set(clientInformation, id);
    return id;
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
      const isFirstPage = !cursor;

      // A post's comments can live in two places: replies in the channel that
      // reference the post message, and messages in a thread started from it.
      // Never read the whole channel — unrelated chatter is not a comment.
      const keptCommentIds = new Set<string>(pageCursor.keptCommentIds ?? []);
      const comments: SocialCommentDTO[] = [];

      // The post message carries a `thread` stub when a thread was started
      // from it (discord.js reads it the same way). Look it up once.
      let threadId = pageCursor.threadId;
      if (isFirstPage) {
        threadId = null;
        try {
          const postMessage = (await (
            await this.fetch(
              `https://discord.com/api/channels/${id}/messages/${postId}`,
              { headers }
            )
          ).json()) as any;
          threadId = postMessage?.thread?.id ?? null;
        } catch (err) {
          // A deleted post has no replies; any other failure means the sweep
          // is incomplete and must be surfaced instead of reconciled.
          if (!this.isUnknownMessageError(err)) throw err;
        }
      }

      let threadBefore = isFirstPage ? undefined : pageCursor.threadBefore;
      let threadExhausted = !threadId || threadBefore === null;

      let channelAfter = pageCursor.channelAfter;
      if (isFirstPage || channelAfter === undefined) channelAfter = postId;
      let channelExhausted = channelAfter === null;

      // Thread messages are all user-authored messages in the post's thread.
      // Paginate newest first. Keep reading until a page yields a comment or
      // the source is exhausted, so an empty page never leaves a cursor.
      let threadPages = 0;
      while (threadId && !threadExhausted && !comments.length) {
        threadPages++;
        let url = `https://discord.com/api/channels/${threadId}/messages?limit=${limit}`;
        if (threadBefore) url += `&before=${threadBefore}`;
        const page: unknown = await (await this.fetch(url, { headers })).json();
        // A non-list 200 is a malformed response, not an empty page: treating
        // it as exhaustion would let a complete sweep soft-delete comments.
        if (!Array.isArray(page)) {
          throw new Error('Discord returned a malformed thread messages page');
        }
        const messages = page as any[];
        if (!messages.length) {
          threadExhausted = true;
          threadBefore = null;
          break;
        }
        for (const msg of messages) {
          if (msg?.id && this.isUserMessage(msg)) {
            comments.push(this.toComment(msg, postId));
          }
        }
        threadBefore = messages[messages.length - 1]?.id ?? null;
        if (messages.length < limit || !threadBefore) {
          threadExhausted = true;
          threadBefore = null;
        }
        if (!threadExhausted && !comments.length && threadPages >= DiscordProvider.MAX_PAGES_PER_CALL) {
          // Surface an incomplete sweep instead of returning an empty page.
          throw new Error(
            `Discord comment sync stopped after ${threadPages} thread pages without finding a comment`
          );
        }
      }

      // Channel replies: read forward from the post, oldest first, so a
      // comment is kept before any reply to it. A message can only reply to
      // the post or to an already-kept comment; everything older cannot.
      let channelPages = 0;
      while (!channelExhausted && !comments.length) {
        const after = channelAfter || postId;
        const url = `https://discord.com/api/channels/${id}/messages?limit=${limit}&after=${after}`;
        channelPages++;
        const page: unknown = await (await this.fetch(url, { headers })).json();
        // A non-list 200 is a malformed response, not an empty page: treating
        // it as exhaustion would let a complete sweep soft-delete comments.
        if (!Array.isArray(page)) {
          throw new Error('Discord returned a malformed channel messages page');
        }
        const messages = [...page] as any[];
        messages.sort((a: any, b: any) => this.compareSnowflakes(a?.id, b?.id) ?? 0);

        let reachedPost = false;
        for (const msg of messages) {
          const order = this.compareSnowflakes(msg?.id, postId);
          if (order !== null && order <= 0) {
            // A message at or before the post cannot reply to it.
            reachedPost = true;
            continue;
          }
          const reference = msg?.message_reference;
          const parentId = reference?.message_id;
          const isReply =
            this.isUserMessage(msg) &&
            reference?.type !== 1 &&
            (parentId === String(postId) || keptCommentIds.has(parentId));
          if (!isReply) continue;
          keptCommentIds.add(String(msg.id));
          comments.push(this.toComment(msg, postId));
        }

        channelAfter = messages[messages.length - 1]?.id ?? null;
        if (reachedPost || messages.length < limit || !channelAfter) {
          channelExhausted = true;
          channelAfter = null;
        }
        if (comments.length) break;
        if (!channelExhausted && channelPages >= DiscordProvider.MAX_PAGES_PER_CALL) {
          // Fail loudly: the service then skips reconciliation and keeps its
          // stored comments instead of treating this as a complete sweep.
          throw new Error(
            `Discord comment sync stopped after ${channelPages} channel pages without finding a comment`
          );
        }
      }

      // Discord addresses the guild by `internalId` while our messages carry
      // the bot's user id, so the author-id matcher in comment sync can never
      // match them. Look the bot identity up only when a page actually holds a
      // bot-authored message, then flag exactly our own messages. Another
      // bot's message stays incoming.
      if (comments.some((comment) => comment.raw?.author?.bot === true)) {
        const botUserId = await this.getBotUserId(botToken, clientInformation);
        for (const comment of comments) {
          if (
            comment.raw?.author?.bot === true &&
            String(comment.raw?.author?.id) === botUserId
          ) {
            comment.isOwn = true;
          }
        }
      }

      const threadDone = !threadId || threadExhausted;
      const nextCursor =
        channelExhausted && threadDone
          ? undefined
          : JSON.stringify({
              channelAfter: channelExhausted ? null : channelAfter ?? postId,
              keptCommentIds: [...keptCommentIds],
              threadId: threadId ?? null,
              threadBefore: threadDone ? null : threadBefore ?? null,
            });

      const byId = new Map<string, SocialCommentDTO>();
      for (const comment of comments) {
        if (comment?.platformCommentId) byId.set(comment.platformCommentId, comment);
      }
      return { comments: [...byId.values()], nextCursor };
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
      // Surface the failure so the comments service keeps the stored state and
      // the UI can revert its optimistic toggle. Other providers (Mastodon,
      // Facebook, Instagram, LinkedIn) rethrow too; swallowing it here used to
      // report a like/unlike that Discord rejected (e.g. missing Add Reactions).
      this.logger.error(
        `Discord likeComment error: ${(err as Error)?.message || String(err)}`
      );
      throw err;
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
