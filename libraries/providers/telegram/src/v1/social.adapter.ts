import {
  AnalyticsData,
  AuthTokenDetails,
  ChannelSetupDescriptor,
  DeletePostDetails,
  PostDetails,
  PostResponse,
  SocialCommentDTO,
  SocialCommentUpdatesResult,
  SocialProvider,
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
import { ClientInformation, runSocialDelete, SocialNotFoundError } from '@postmill-ai/provider-kernel';
import { Logger } from '@nestjs/common';

import { metadata as providerMetadata } from './metadata';
import {
  getTelegramUpdateReader,
  StagedRepliesBatch,
} from './update-reader';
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
    if (chatId && chatType === 'private') {
      try {
        await bot.sendMessage(
          chatId,
          `Almost! Post "/connect ${query.word}" in your channel or group (where this bot is an admin) — not here in our private chat.`
        );
      } catch (err) {
        reader.releaseConnect(match.update_id);
        throw err;
      }
      // Keep polling: the command in a DM is not a channel to connect.
      return {};
    }

    // prevents the code from running while chatId is still undefined to avoid the error 'ETELEGRAM: 400 Bad Request: chat_id is empty'. the code would still work eventually but console spam is not pretty
    if (chatId) {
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
    }

    // No chat yet: the dialog keeps polling. There is deliberately no cursor
    // in the response — advancement is owned by the reader (see update-reader).
    return chatId ? { chatId } : {};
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
      const mimeType = mime.getType(mediaUrl); // Detect MIME type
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
          filename: media.path.split('/').pop(),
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
  ): Promise<number | null> {
    const bot = this.createBot(botToken || '');
    let messageId: number | null = null;
    const mediaFiles = message.media || [];
    const text = striptags(message.message || '', ['u', 'strong', 'p'])
      .replace(/<strong>/g, '<b>')
      .replace(/<\/strong>/g, '</b>')
      .replace(/<p>(.*?)<\/p>/g, '$1\n');

    const processedMedia = this.processMedia(mediaFiles);

    // if there's no media, bot sends a text message only
    if (processedMedia.length === 0) {
      const response = await bot.sendMessage(accessToken, text, {
        parse_mode: 'HTML',
        ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      });
      messageId = response.message_id;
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
      messageId = response.message_id;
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

        const response = await bot.sendMediaGroup(
          accessToken,
          mediaGroup as any[],
          {
            ...(replyToMessageId && i === 0
              ? { reply_to_message_id: replyToMessageId }
              : {}),
          }
        );
        if (i === 0) {
          messageId = response[0].message_id;
        }
      }
    }

    return messageId;
  }

  async deletePost(
    _id: string,
    accessToken: string,
    postDetails: DeletePostDetails,
    _integration: Integration,
    clientInformation?: ClientInformation
  ) {
    const bot = this.createBot(this.botToken(clientInformation));
    return runSocialDelete(async () => {
      try {
        await bot.deleteMessage(accessToken, Number(postDetails.releaseId));
      } catch (error: any) {
        if (String(error?.message).includes('message to delete not found')) {
          throw new SocialNotFoundError('Telegram message not found');
        }
        throw error;
      }
    });
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
    clientInformation?: ClientInformation
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;

    const messageId = await this.sendMessage(accessToken, firstPost, undefined, this.botToken(clientInformation));

    // for private groups/channels message.id is undefined so the link generated by Postmill will be unusable "https://t.me/c/undefined/16"
    // to avoid that, we use accessToken instead of message.id and we generate the link manually removing the -100 from the start.
    if (messageId) {
      return [
        {
          id: firstPost.id,
          postId: String(messageId),
          releaseURL: `https://t.me/${
            id !== 'undefined' ? id : `c/${accessToken.replace('-100', '')}`
          }/${messageId}`,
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
    const replyToId = Number(lastCommentId || postId);

    const messageId = await this.sendMessage(accessToken, commentPost, replyToId, this.botToken(clientInformation));

    if (messageId) {
      return [
        {
          id: commentPost.id,
          postId: String(messageId),
          releaseURL: `https://t.me/${
            id !== 'undefined' ? id : `c/${accessToken.replace('-100', '')}`
          }/${messageId}`,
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

    return {
      // Message ids repeat across chats, so a presence probe for this post must
      // also match the chat the channel posts to (`accessToken` is `chat.id`).
      comments: updates
        .filter(
          (u) => u.chatPlatformId === accessToken && u.postPlatformId === postId
        )
        .map((u) => u.comment),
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
    const token = this.botToken(clientInformation);
    const bot = this.createBot(token);
    // Shared with `getBotId` so a connect poll and a comment drain never
    // acknowledge each other's updates. The cursor is only a hint: the reader
    // returns a new one after the caller persists this batch.
    const reader = getTelegramUpdateReader(token);
    await reader.poll(bot, cursor);
    return reader.takeReplies();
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
    const bot = this.createBot(this.botToken(clientInformation));
    try {
      const chatId = accessToken;
      const response = await bot.sendMessage(chatId, message, {
        reply_to_message_id: parseInt(parentCommentId, 10),
        parse_mode: 'HTML',
      });

      return {
        platformCommentId: String(response.message_id),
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
