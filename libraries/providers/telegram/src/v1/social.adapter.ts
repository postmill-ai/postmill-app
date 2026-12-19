import {
  AnalyticsData,
  AuthTokenDetails,
  BadBody,
  ChannelSetupDescriptor,
  DeletePostDetails,
  isRefreshTokenError,
  PostDetails,
  PostResponse,
  redactError,
  SocialCommentAmbiguousError,
  SocialCommentDTO,
  SocialCommentReplyContext,
  SocialCommentUpdatesResult,
  SocialProvider,
  SocialRateLimitError,
} from '@postmill-ai/provider-kernel';
import { makeId, makeOauthState } from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { SocialAbstract } from '@postmill-ai/provider-kernel';
//@ts-ignore
import mime from 'mime';
import TelegramBot from 'node-telegram-bot-api';
import { Integration } from '@prisma/client';
import striptags from 'striptags';
import { getOrgCredential } from '@postmill-ai/provider-kernel';
import { stripUrlQuery } from '@postmill-ai/helpers/utils/has.extension';
import { ClientInformation, runSocialDelete, splitReleaseIds, SocialNotFoundError } from '@postmill-ai/provider-kernel';
import { Logger } from '@nestjs/common';

import { metadata as providerMetadata } from './metadata';
import {
  getTelegramUpdateReader,
  StagedRepliesBatch,
  TelegramBotUpdateReader,
} from './update-reader';

// Telegram answers 409 "Conflict: can't use getUpdates method while webhook is
// active" when a webhook is registered on the bot. Shared with the backend
// route so the connect dialog can surface the conflict instead of swallowing
// it as an empty poll response.
export function isTelegramWebhookConflict(error: unknown): boolean {
  const message = String((error as Error)?.message || '').toLowerCase();
  return message.includes('webhook') && message.includes('getupdates');
}

export class TelegramProvider extends SocialAbstract implements SocialProvider {
  private readonly logger = new Logger(TelegramProvider.name);
  override maxConcurrentJob = 3; // Telegram has moderate bot API limits
  identifier = 'telegram';
  name = 'Telegram';
  isBetweenSteps = false;
  isWeb3 = true;
  scopes = [] as string[];
  editor = 'html' as const;

  // Bot-token channel: no OAuth, no callback — the token IS the credential
  // (read from the org config's clientId at connect time).
  override setupDescriptor: ChannelSetupDescriptor = {
    authType: 'token',
    credentialFields: [
      {
        key: 'clientId',
        label: 'Bot Token',
        placeholder: 'e.g. 123456789:AAEhBOweik6ad9r_QXMENQjcrGbqCr4K-4rI',
        secret: true,
        help: 'Telegram → @BotFather → /mybots → your bot → API Token',
      },
    ],
    portalUrl: 'https://t.me/botfather',
    portalLabel: 'Telegram BotFather',
    setupSteps: [
      'Open Telegram and start a chat with @BotFather.',
      'Send /newbot (or pick an existing bot with /mybots) and follow the prompts.',
      'Copy the API token BotFather gives you into the field below.',
      'Add the bot to your channel or group as an admin so it can post.',
    ],
  };

  private createBot(token: string): TelegramBot {
    return new TelegramBot(token);
  }

  // Token-only credential: an org config stores the bot token in clientId;
  // the platform env app (TELEGRAM_TOKEN) surfaces it as `token` — reading
  // only client_id broke env-app connects with EFATAL "Bot Token not
  // provided" (observed live). Same pattern as LINE's resolveToken.
  private botToken(clientInformation?: ClientInformation): string {
    return clientInformation?.client_id || clientInformation?.token || '';
  }
  maxLength() {
    return 4096;
  }

  async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
    return {
      refreshToken: '',
      expiresIn: 0,
      accessToken: '',
      id: '',
      name: '',
      picture: '',
      username: '',
    };
  }

  async generateAuthUrl() {
    const state = makeOauthState();
    return {
      url: state,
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
    const bot = this.createBot(this.botToken(clientInformation));
    const chat = await bot.getChat(params.code);

    if (!chat?.id) {
      return 'No chat found';
    }

    const photo = !chat?.photo?.big_file_id
      ? ''
      : await bot.getFileLink(chat.photo.big_file_id);

    // Modified id to work with chat.username (public groups/channels) or chat.id (private groups/channels) when chat.username is not available
    return {
      id: String(chat.username ? chat.username : chat.id),
      name: chat.title!,
      accessToken: String(chat.id),
      refreshToken: '',
      expiresIn: dayjs().add(200, 'year').unix() - dayjs().unix(),
      picture: photo || '',
      username: chat.username!,
    };
  }

  // Bot-token resolution shared by getBotId / getBotMe / botIsAdmin: the warmed
  // per-org credential cache (clientId holds the bot token for this token-only
  // channel). Callers warm the cache via IntegrationManager.getClientInformation,
  // which resolves org BYO credentials first, then the platform env app.
  private resolveBotToken(orgId?: string): string {
    return (orgId && getOrgCredential(orgId, this.identifier, 'clientId')) || '';
  }

  // Telegram permits either a webhook or getUpdates for a bot, never both.
  // Comms used to accept an org's own channel bot token and registered its
  // webhook there, leaving channel connect (getBotId) and comment sync with a
  // 409 "webhook is active" forever. Comms now rejects those tokens, but a bot
  // that still carries that legacy webhook self-heals on the next poll: detach
  // it once and retry. Only the webhook THIS org's comms config registered is
  // ours to remove — a bot shared with another org/deployment, or one whose
  // webhook belongs to the org's own app, keeps its webhook and the conflict is
  // surfaced instead of silently breaking the other side.
  private _isWebhookConflict(error: unknown): boolean {
    return isTelegramWebhookConflict(error);
  }

  private async _hasOwnCommsWebhook(
    bot: TelegramBot,
    commsWebhookToken?: string
  ): Promise<boolean> {
    if (!commsWebhookToken) return false;
    try {
      const info = await bot.getWebHookInfo();
      if (typeof info?.url !== 'string') return false;
      const path = new URL(info.url).pathname.replace(/\/+$/, '');
      return path.endsWith(`/webhooks/comms/telegram/${commsWebhookToken}`);
    } catch {
      return false;
    }
  }

  private async _getUpdates(
    bot: TelegramBot,
    token: string,
    params: Parameters<TelegramBot['getUpdates']>[0],
    commsWebhookToken?: string
  ) {
    try {
      return await bot.getUpdates(params);
    } catch (error) {
      if (
        !this._isWebhookConflict(error) ||
        !token ||
        typeof bot.deleteWebHook !== 'function' ||
        !(await this._hasOwnCommsWebhook(bot, commsWebhookToken))
      ) {
        throw error;
      }
      this.logger.warn(
        "Telegram bot has this org's comms webhook set; detaching it so getUpdates can resume"
      );
      try {
        await bot.deleteWebHook();
      } catch {
        // Keeping the original conflict is more useful than the cleanup error.
        throw error;
      }
      return bot.getUpdates(params);
    }
  }

  // Bot identity (getMe) for the connect dialog — the frontend renders the
  // returned username so the user knows which bot to add to their channel.
  async getBotMe(
    orgId?: string
  ): Promise<{ username?: string; first_name?: string }> {
    const me = await this.createBot(this.resolveBotToken(orgId)).getMe();
    return { username: me.username, first_name: me.first_name };
  }

  async getBotId(
    query: { id?: number; word: string },
    integration?: Integration,
    clientInformation?: ClientInformation,
    options: {
      cursor?: string;
      persistReplies?: (batch: StagedRepliesBatch) => Promise<void>;
    } = {}
  ) {
    const orgId = integration?.organizationId || '';
    const token =
      this.botToken(clientInformation) || this.resolveBotToken(orgId);
    const bot = this.createBot(token);
    // `getUpdates` is a single queue per bot: reading it here with the
    // client-supplied offset used to acknowledge pending comment replies
    // without saving them. Both this connect poll and the comment drain go
    // through the shared per-bot reader, which only advances the offset past
    // updates it cannot lose. `query.id` is intentionally ignored — a
    // browser-supplied id can never be an acknowledgement cursor.
    //
    // The connect poll pages past a backlog (so a `/connect` behind a full
    // page of channel chatter is still reached) and hands replies to the
    // comment-sync sink before acknowledging them.
    const reader = getTelegramUpdateReader(token);
    await reader.poll(bot, options.cursor, {
      drainPages: true,
      persistReplies: options.persistReplies,
      getUpdates: (params) =>
        this._getUpdates(
          bot,
          token,
          params,
          clientInformation?.commsWebhookToken
        ),
    });
    const match = reader.takeConnect(query.word);
    // get correct chatId based on the channel type
    const chatId = match?.message?.chat?.id || match?.channel_post?.chat?.id;

    // A /connect word DMed to the bot is a misfire (observed live, twice): the
    // command must be a post in the user's channel/group. Connecting the DM
    // would "succeed" but publish to the user's private chat with the bot —
    // guide them and keep polling instead.
    const chatType =
      match?.message?.chat?.type || match?.channel_post?.chat?.type;
    if (match && chatId && chatType === 'private') {
      try {
        await bot.sendMessage(
          chatId,
          `Almost! Post "/connect ${query.word}" in your channel or group (where this bot is an admin) — not here in our private chat.`
        );
      } catch (err) {
        reader.releaseConnect(match.update_id);
        throw err;
      }
      // The private-chat command is handled (as a misfire); persist the
      // settled cursor so other replicas do not replay it.
      await this._settleConnectCursor(reader, options.persistReplies);
      // Keep polling: the command in a DM is not a channel to connect.
      return {};
    }

    // prevents the code from running while chatId is still undefined to avoid the error 'ETELEGRAM: 400 Bad Request: chat_id is empty'. the code would still work eventually but console spam is not pretty
    if (match && chatId) {
      try {
        //get the numberic ID of the bot
        const botId = (await bot.getMe()).id;
        // check if the bot is an admin in the chat
        const isAdmin = await this.botIsAdmin(chatId, botId, orgId);
        // get the messageId of the message that triggered the connection
        const connectMessageId =
          match?.message?.message_id || match?.channel_post?.message_id;

        if (!isAdmin) {
          // alternatively you can replace this with a console.log if you do not want to inform the user of the bot's admin status.
          // The connection itself already succeeded, so a failed notice is
          // only a warning: awaiting it here keeps a rejection from escaping
          // as an unhandled rejection (which exits the process on Node >= 15).
          try {
            await bot.sendMessage(
              chatId,
              "Connection Successful. I don't have admin privileges to delete these messages, please go ahead and remove them yourself."
            );
          } catch (err) {
            this.logger.warn(
              `Telegram connect notice could not be sent: ${
                (err as Error)?.message || 'unknown error'
              }`
            );
          }
        } else {
          // Delete the message that triggered the connection
          await bot.deleteMessage(chatId, connectMessageId);
          // Send success message to the chat
          const successMessage = await bot.sendMessage(
            chatId,
            'Connection Successful. Message will be deleted in 10 seconds.'
          );
          // Delete the success message after 10 seconds. The user may already
          // have deleted it, so a rejection is expected and must not escape
          // the timer callback as an unhandled rejection.
          setTimeout(async () => {
            try {
              await bot.deleteMessage(chatId, successMessage.message_id);
              console.log('Success message deleted.');
            } catch (err) {
              this.logger.warn(
                `Telegram connect message could not be deleted: ${
                  (err as Error)?.message || 'unknown error'
                }`
              );
            }
          }, 10000);
        }
      } catch (err) {
        reader.releaseConnect(match.update_id);
        throw err;
      }
      // The connect is handled: persist the settled cursor (including any
      // replies staged on the same page) before releasing the bot lease so no
      // other replica replays this command.
      await this._settleConnectCursor(reader, options.persistReplies);
    }

    // No chat yet: the dialog keeps polling. There is deliberately no cursor
    // in the response — advancement is owned by the reader (see update-reader).
    return chatId ? { chatId } : {};
  }

  private async _settleConnectCursor(
    reader: TelegramBotUpdateReader,
    persistReplies?: (batch: StagedRepliesBatch) => Promise<void>
  ): Promise<void> {
    if (!persistReplies) return;
    const batch = reader.takeReplies();
    if (batch.updates.length > 0 || batch.nextCursor !== undefined) {
      await persistReplies(batch);
      reader.confirmRepliesPersisted();
    }
  }

  private processMedia(mediaFiles: PostDetails['media']) {
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5000';
    const uploadDir = process.env.UPLOAD_DIRECTORY;
    const staticDir = process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY || 'uploads';
    return (mediaFiles || []).map((media) => {
      let mediaUrl = media.path;
      // Local uploads resolve to the file on disk so the Bot API gets a real
      // multipart upload: a stripped hostless path 400s ("invalid file HTTP
      // URL specified: URL host is empty", observed live), and a FRONTEND_URL
      // fetch only works when the deployment is publicly reachable. Remote
      // storage (S3/R2) URLs pass through untouched.
      if (
        uploadDir &&
        (process.env.STORAGE_PROVIDER || 'local').trim().toLowerCase() !== 's3'
      ) {
        const localPrefix = `${frontendUrl}/${staticDir}/`;
        const relPrefix = `/${staticDir}/`;
        if (mediaUrl.startsWith(localPrefix)) {
          mediaUrl = mediaUrl.replace(localPrefix, `${uploadDir}/`);
        } else if (mediaUrl.startsWith(relPrefix)) {
          mediaUrl = mediaUrl.replace(relPrefix, `${uploadDir}/`);
        }
      }
      //get mime type to pass contentType to telegram api.
      //some photos and videos might not pass telegram api restrictions, so they are sent as documents instead of returning errors
      // Read the extension from the URL path: mime.getType inspects the whole
      // string, so a query string would hide it and send the photo as a
      // document.
      const mimeType = mime.getType(stripUrlQuery(mediaUrl)); // Detect MIME type
      let mediaType: 'photo' | 'video' | 'document';

      if (mimeType?.startsWith('image/')) {
        mediaType = 'photo';
      } else if (mimeType?.startsWith('video/')) {
        mediaType = 'video';
      } else {
        mediaType = 'document';
      }

      return {
        type: mediaType,
        media: mediaUrl,
        fileOptions: {
          filename: stripUrlQuery(media.path).split('/').pop(),
          contentType: mimeType || 'application/octet-stream',
        },
      };
    });
  }

  private async sendMessage(
    accessToken: string,
    message: PostDetails,
    replyToMessageId?: number,
    botToken?: string
  ): Promise<number[]> {
    const bot = this.createBot(botToken || '');
    const messageIds: number[] = [];
    const mediaFiles = message.media || [];
    const text = striptags(message.message || '', [
      'u',
      'strong',
      'p',
      'em',
      's',
      'code',
    ])
      .replace(/<strong>/g, '<b>')
      .replace(/<\/strong>/g, '</b>')
      // Telegram accepts <i>, <s> and <code>; the composer's html editor now
      // emits <em>, <s> and <code> for Italic, Strikethrough and Monospace.
      .replace(/<em>/g, '<i>')
      .replace(/<\/em>/g, '</i>')
      .replace(/<p>(.*?)<\/p>/g, '$1\n');

    const processedMedia = this.processMedia(mediaFiles);

    // if there's no media, bot sends a text message only
    if (processedMedia.length === 0) {
      const response = await bot.sendMessage(accessToken, text, {
        parse_mode: 'HTML',
        ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      });
      messageIds.push(response.message_id);
    }
    // if there's only one media, bot sends the media with the text message as caption
    else if (processedMedia.length === 1) {
      const media = processedMedia[0];
      const options = {
        caption: text,
        parse_mode: 'HTML' as const,
        ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      };
      const response =
        media.type === 'video'
          ? await bot.sendVideo(
              accessToken,
              media.media,
              options,
              media.fileOptions
            )
          : media.type === 'photo'
          ? await bot.sendPhoto(
              accessToken,
              media.media,
              options,
              media.fileOptions
            )
          : await bot.sendDocument(
              accessToken,
              media.media,
              options,
              media.fileOptions
            );
      messageIds.push(response.message_id);
    }
    // if there are multiple media, bot sends them as a media group - max 10 media per group - with the text as a caption (if there are more than 1 group, the caption will only be sent with the first group)
    else {
      const mediaGroups = this.chunkMedia(processedMedia, 10);
      for (let i = 0; i < mediaGroups.length; i++) {
        const mediaGroup = mediaGroups[i].map((m, index) => ({
          type: m.type === 'document' ? 'document' : m.type, // Documents are not allowed in media groups
          media: m.media,
          caption: i === 0 && index === 0 ? text : undefined,
          parse_mode: 'HTML',
        }));

        const sendGroup = () =>
          bot.sendMediaGroup(accessToken, mediaGroup as any[], {
            ...(replyToMessageId && i === 0
              ? { reply_to_message_id: replyToMessageId }
              : {}),
          });
        // Only the first group may surface a retriable failure: once a group is
        // live, retrying the step would send every earlier group again.
        const response =
          i === 0 ? await sendGroup() : await this.fetchAfterWrite(sendGroup);
        // Telegram returns one Message per album item. Record every id — the
        // publish row stores them as a comma-separated releaseId so "Delete
        // everywhere" can remove the whole album, not just its first message.
        messageIds.push(...response.map((sent) => sent.message_id));
      }
    }

    return messageIds;
  }

  async deletePost(
    _id: string,
    accessToken: string,
    postDetails: DeletePostDetails,
    _integration: Integration,
    clientInformation?: ClientInformation
  ) {
    const bot = this.createBot(this.botToken(clientInformation));
    let alreadyDeleted = true;

    for (const releaseId of splitReleaseIds(postDetails.releaseId)) {
      const result = await runSocialDelete(async () => {
        try {
          await bot.deleteMessage(accessToken, Number(releaseId));
        } catch (error: any) {
          if (String(error?.message).includes('message to delete not found')) {
            throw new SocialNotFoundError('Telegram message not found');
          }
          throw error;
        }
      });
      if (result.status === 'deleted') {
        alreadyDeleted = false;
      }
    }

    return {
      status: alreadyDeleted ? ('already_deleted' as const) : ('deleted' as const),
    };
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;

    const messageIds = await this.sendMessage(accessToken, firstPost, undefined, this.botToken(clientInformation));
    const [primaryMessageId] = messageIds;

    // for private groups/channels message.id is undefined so the link generated by Postmill will be unusable "https://t.me/c/undefined/16"
    // to avoid that, we use accessToken instead of message.id and we generate the link manually removing the -100 from the start.
    if (primaryMessageId) {
      return [
        {
          id: firstPost.id,
          // Compound release id: one id per message Telegram created for this
          // post (an album has one message per media item, and >10 media spans
          // multiple albums). deletePost splits and removes every message.
          postId: messageIds.join(','),
          releaseURL: `https://t.me/${
            id !== 'undefined' ? id : `c/${accessToken.replace('-100', '')}`
          }/${primaryMessageId}`,
          status: 'completed',
        },
      ];
    }

    return [];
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
    const [commentPost] = postDetails;
    // A post or earlier comment with several media items is stored as a
    // comma-separated release id; Telegram replies target a single message.
    const replyToId = Number(splitReleaseIds(lastCommentId || postId)[0]);

    const messageIds = await this.sendMessage(accessToken, commentPost, replyToId, this.botToken(clientInformation));
    const [primaryMessageId] = messageIds;

    if (primaryMessageId) {
      return [
        {
          id: commentPost.id,
          postId: messageIds.join(','),
          releaseURL: `https://t.me/${
            id !== 'undefined' ? id : `c/${accessToken.replace('-100', '')}`
          }/${primaryMessageId}`,
          status: 'completed',
        },
      ];
    }

    return [];
  }
  // chunkMedia is used to split media into groups of "size". 10 is used here because telegram api allows a maximum of 10 media per group
  private chunkMedia(media: { type: string; media: string }[], size: number) {
    const result = [];
    for (let i = 0; i < media.length; i += size) {
      result.push(media.slice(i, i + size));
    }
    return result;
  }

  override get commentsCapabilities() {
    // `getUpdates` is a bot-wide queue, not a per-post list: an empty page means
    // "no new updates", never "every stored comment was deleted". Reconcile is
    // therefore disabled for Telegram (see SocialCommentsService.syncComments).
    return { read: true, reply: true, like: false, reconcileDeletions: false };
  }

  // Kept for the per-post comment surface (presence probes and older callers).
  // It deliberately does not advance the bot offset: a per-post sync must never
  // acknowledge updates that belong to other posts. The service drains the queue
  // through fetchCommentUpdates and persists the results before acknowledging.
  async fetchComments(
    id: string,
    accessToken: string,
    postId: string,
    _cursor: string | undefined,
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<{ comments: SocialCommentDTO[]; nextCursor?: string }> {
    const { updates } = await this.fetchCommentUpdates(
      id,
      accessToken,
      integration,
      undefined,
      clientInformation
    );

    const postIds = new Set(splitReleaseIds(postId));

    return {
      // Message ids repeat across chats, so a presence probe for this post must
      // also match the chat the channel posts to (`accessToken` is `chat.id`).
      // Album posts store a compound release id ('42,43'); a reply can target
      // any message id in that album.
      comments: updates
        .filter(
          (u) => u.chatPlatformId === accessToken && postIds.has(u.postPlatformId)
        )
        .map((u) => u.comment),
    };
  }

  /**
   * Work out which (chat, message id) a reply belongs to. Usually the replied-to
   * message is in the same chat, but a Telegram channel post with a linked
   * discussion group is automatically copied into that group and comments there
   * reply to the group copy. The copy has its own chat/message id and carries
   * the original channel post in `forward_origin` (Bot API 7.0+) or the legacy
   * `forward_from_chat` / `forward_from_message_id`.
   *
   * Only Telegram's own automatic copy (`is_automatic_forward`) is trusted: a
   * user-made forward carries the same origin fields, so treating it as the
   * channel would let anyone redirect a reply into another org's inbox. A
   * manual forward keeps its own chat and message id.
   */
  private resolveCommentTarget(
    msg: TelegramBot.Message | undefined
  ): { chatPlatformId: string; postPlatformId: string } | undefined {
    const replyTo = msg?.reply_to_message;
    if (!msg || !replyTo) {
      return undefined;
    }

    if (replyTo.is_automatic_forward === true) {
      const origin = (replyTo as any).forward_origin;
      const channelId =
        origin?.type === 'channel' ? origin.chat?.id : replyTo.forward_from_chat?.id;
      const channelMessageId =
        origin?.type === 'channel'
          ? origin.message_id
          : replyTo.forward_from_message_id;
      if (channelId == null || channelMessageId == null) {
        return undefined;
      }
      return {
        chatPlatformId: String(channelId),
        postPlatformId: String(channelMessageId),
      };
    }

    const chatId = replyTo.chat?.id ?? msg.chat?.id;
    if (chatId === undefined || chatId === null) {
      return undefined;
    }

    return {
      chatPlatformId: String(chatId),
      postPlatformId: String(replyTo.message_id),
    };
  }

  /**
   * Drain the bot's pending `getUpdates` queue once. Every reply is returned
   * with the post message id it belongs to, so one read can dispatch comments to
   * multiple posts. `nextCursor` is only an acknowledgement hint: the sync
   * service stores it after the comments are persisted, and passes it back here
   * on the next read (which is what confirms the previous batch to Telegram).
   */
  async fetchCommentUpdates(
    _id: string,
    _accessToken: string,
    _integration: Integration,
    cursor: string | undefined,
    clientInformation?: ClientInformation
  ): Promise<SocialCommentUpdatesResult> {
    const botToken = this.botToken(clientInformation);
    const bot = this.createBot(botToken);
    // Shared with `getBotId` so a connect poll and a comment drain never
    // acknowledge each other's updates. The cursor is only a hint: the reader
    // returns a new one after the caller persists this batch.
    const reader = getTelegramUpdateReader(botToken);
    await reader.poll(bot, cursor, {
      getUpdates: (params) =>
        this._getUpdates(
          bot,
          botToken,
          params,
          clientInformation?.commsWebhookToken
        ),
    });
    return reader.takeReplies();
  }

  /**
   * Telegram stores a channel's discussion-group comments in the group chat, so
   * a reply must go to the chat the comment came from (the group), not to the
   * channel where that message id does not exist. The stored comment's raw
   * payload carries its `chat.id`; fall back to the connected chat for legacy
   * rows that have no raw payload.
   */
  private resolveReplyChatId(
    accessToken: string,
    replyContext?: SocialCommentReplyContext
  ): string | number {
    if (replyContext?.parentCommentRaw) {
      try {
        const chatId = JSON.parse(replyContext.parentCommentRaw)?.chat?.id;
        if (chatId !== undefined && chatId !== null) {
          return chatId;
        }
      } catch {
        // Legacy/non-JSON raw payload: keep the connected chat.
      }
    }
    return accessToken;
  }

  private telegramErrorStatus(err: unknown): number | undefined {
    if (err && typeof err === 'object') {
      const candidate = err as {
        status?: unknown;
        statusCode?: unknown;
        response?: { status?: unknown; statusCode?: unknown };
      };
      for (const value of [
        candidate.status,
        candidate.statusCode,
        candidate.response?.status,
        candidate.response?.statusCode,
      ]) {
        if (typeof value === 'number' && Number.isFinite(value)) {
          return value;
        }
      }
    }
    const message = err instanceof Error ? err.message : String(err ?? '');
    const match = /ETELEGRAM:\s*(\d{3})\b/.exec(message);
    return match ? Number(match[1]) : undefined;
  }

  private telegramErrorMessage(err: unknown): string {
    const message =
      err instanceof Error ? err.message : String(err ?? 'Unknown Error');
    return redactError(message.replace(/\s+/g, ' ').trim(), 240) || 'Unknown Error';
  }

  async replyToComment(
    id: string,
    accessToken: string,
    postId: string,
    parentCommentId: string,
    message: string,
    integration: Integration,
    clientInformation?: ClientInformation,
    postSettings?: Record<string, any>,
    replyContext?: SocialCommentReplyContext
  ): Promise<SocialCommentDTO> {
    const bot = this.createBot(this.botToken(clientInformation));
    const ambiguousMessage =
      'Telegram did not confirm whether the reply was posted. Check the comment on Telegram before trying again.';

    let response: any;
    try {
      const chatId = this.resolveReplyChatId(accessToken, replyContext);
      response = await bot.sendMessage(chatId, message, {
        reply_to_message_id: parseInt(parentCommentId, 10),
        parse_mode: 'HTML',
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
      const status = this.telegramErrorStatus(err);
      if (status === 429) {
        throw new SocialRateLimitError(
          this.identifier,
          429,
          `Telegram is rate-limiting requests: ${this.telegramErrorMessage(err)}`
        );
      }
      if (typeof status === 'number' && status >= 400 && status < 500) {
        const detail = this.telegramErrorMessage(err);
        throw new BadBody(
          this.identifier,
          JSON.stringify({ error: detail }),
          '{}',
          `Telegram rejected the reply: ${detail}`,
          status
        );
      }
      if (typeof status === 'number' && status >= 500) {
        throw new SocialCommentAmbiguousError(
          this.identifier,
          ambiguousMessage,
          status
        );
      }
      throw new SocialCommentAmbiguousError(this.identifier, ambiguousMessage);
    }

    const messageId = response?.message_id;
    if (
      messageId === undefined ||
      messageId === null ||
      String(messageId).trim() === ''
    ) {
      throw new SocialCommentAmbiguousError(this.identifier, ambiguousMessage);
    }

    return {
      platformCommentId: String(messageId),
      parentPlatformCommentId: parentCommentId,
      author: {
        id: integration.internalId,
        name: integration.name,
        username: integration.profile,
        picture: integration.picture,
      },
      content: message,
      createdAt: new Date().toISOString(),
      // Keep the sent message (with its `chat.id`): the bot never receives
      // its own messages through getUpdates, so this is the only record of
      // the chat a reply to this reply belongs in.
      raw: response,
    };
  }

  // Channel-level analytics: subscriber (member) count via the Bot API's
  // getChatMemberCount. `accessToken` is the chat id (see authenticate()).
  // Per-post `views` are NOT retrievable through the Bot API (they require
  // MTProto) — see su-provider-analytics.md, so there is no postAnalytics().
  async analytics(
    id: string,
    accessToken: string,
    date: number,
    clientInformation?: ClientInformation
  ): Promise<AnalyticsData[]> {
    try {
      const bot = this.createBot(this.botToken(clientInformation));
      const count = await bot.getChatMemberCount(accessToken);
      if (count === undefined || count === null) {
        return [];
      }
      return [
        {
          label: 'Followers',
          data: [
            { total: String(count), date: dayjs().format('YYYY-MM-DD') },
          ],
        },
      ];
    } catch (err) {
      this.logger.warn('Telegram analytics failed');
      return [];
    }
  }

  async botIsAdmin(chatId: number, botId: number, orgId?: string): Promise<boolean> {
    const bot = this.createBot(this.resolveBotToken(orgId));
    try {
      const chatMember = await bot.getChatMember(chatId, botId);

      if (
        chatMember.status === 'administrator' ||
        chatMember.status === 'creator'
      ) {
        const permissions = (chatMember as any).can_delete_messages;
        return !!permissions; // Return true if bot can delete messages
      }

      return false;
    } catch (error) {
      console.error(
        'Error checking bot privileges:',
        (error as Error)?.message || 'unknown'
      );
      return false;
    }
  }
}

// ---- provider-kernel module (relocated step 7.5.1) ----
import {
  ProviderModule as __ProviderModule,
  SocialProviderKernelAdapter as __Bridge,
  PROVIDER_CAPABILITIES as __CAPS,
} from '@postmill-ai/provider-kernel';

const __adapter = new TelegramProvider();

export const telegramSocialModule: __ProviderModule<any, any> = {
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
