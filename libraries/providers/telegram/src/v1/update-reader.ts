import TelegramBot from 'node-telegram-bot-api';
import { SocialCommentUpdate } from '@postmill-ai/provider-kernel';

// A `/connect <word>` command must be handled by the connect dialog, never by
// the comment drain. The word is generated per dialog, so an old command is
// harmless once it expires.
const CONNECT_COMMAND = /^\/connect\s+(\S+)\s*$/;
const CONNECT_TTL_MS = 5 * 60 * 1000;
const UPDATES_LIMIT = 100;

interface ConnectCommand {
  word: string;
}

interface StagedUpdate {
  update: TelegramBot.Update;
  stagedAt: number;
  connect?: ConnectCommand;
  reply?: SocialCommentUpdate;
  connectClaimed?: boolean;
  replyDelivered?: boolean;
}

/**
 * The Bot API exposes one `getUpdates` queue per bot — not one per channel or
 * post. Reading it with a newer `offset` permanently acknowledges every update
 * below that offset, so the connect poll and the comment drain cannot each keep
 * their own cursor: whichever runs first eats the other's pending updates.
 *
 * This reader is the single owner of that queue. Both the connect dialog
 * (`getBotId`) and comment sync (`fetchCommentUpdates`) read through it:
 *
 * - It drains the queue with the last acknowledged offset and stages connect
 *   messages and replies separately.
 * - It never advances the offset on its own. A candidate `nextCursor` is only
 *   produced once every staged update has been consumed (connects matched or
 *   expired, replies handed to the comment sync), and only the caller that
 *   persists comments stores it. Passing that cursor back on the next read is
 *   what acknowledges the batch to Telegram.
 * - A cursor that has not been stored replays the same batch; comment upserts
 *   are idempotent, so retries never lose an update.
 *
 * One reader per bot token is shared across provider instances in the process
 * (the controller constructs a new `TelegramProvider` per request, and all
 * channels on one bot share the same queue).
 */
export class TelegramBotUpdateReader {
  private safeOffset?: number;
  private nextOffset?: number;
  private maxUpdateId?: number;
  private pending = new Map<number, StagedUpdate>();
  private handledConnects = new Set<number>();
  // Serialize reads per bot: overlapping `getUpdates` calls for one bot are
  // rejected by Telegram with 409.
  private queue: Promise<unknown> = Promise.resolve();

  poll(bot: TelegramBot, cursor?: string): Promise<void> {
    const run = this.queue.then(() => this._poll(bot, cursor));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** A staged /connect command for this dialog's word, or undefined. */
  takeConnect(word: string): TelegramBot.Update | undefined {
    for (const [updateId, item] of this.pending) {
      if (
        item.connect &&
        !item.connectClaimed &&
        item.connect.word === word
      ) {
        item.connectClaimed = true;
        this.handledConnects.add(updateId);
        this.updateCandidateCursor();
        return item.update;
      }
    }
    return undefined;
  }

  /**
   * Put a claimed connect command back after the connect handler failed, so the
   * dialog's next poll retries it instead of waiting for the command to expire.
   */
  releaseConnect(updateId: number): void {
    const item = this.pending.get(updateId);
    if (!item?.connect) {
      return;
    }
    item.connectClaimed = false;
    this.handledConnects.delete(updateId);
    this.updateCandidateCursor();
  }

  /**
   * Every reply currently staged. The items stay staged until the caller
   * persists them and its stored cursor comes back, so a failed sync replays
   * the batch instead of losing it.
   */
  takeReplies(): { updates: SocialCommentUpdate[]; nextCursor?: string } {
    const updates: SocialCommentUpdate[] = [];
    for (const item of this.pending.values()) {
      if (item.reply) {
        item.replyDelivered = true;
        updates.push(item.reply);
      }
    }
    this.updateCandidateCursor();
    return {
      updates,
      ...(this.nextOffset !== undefined
        ? { nextCursor: String(this.nextOffset) }
        : {}),
    };
  }

  /** The safe cursor for the next acknowledgement, once every item is claimed. */
  candidateCursor(): string | undefined {
    this.updateCandidateCursor();
    return this.nextOffset !== undefined ? String(this.nextOffset) : undefined;
  }

  private async _poll(bot: TelegramBot, cursor?: string): Promise<void> {
    const parsed = cursor ? parseInt(cursor, 10) : undefined;
    if (parsed !== undefined && Number.isFinite(parsed)) {
      if (this.nextOffset !== undefined && parsed >= this.nextOffset) {
        // The caller persisted the candidate cursor: this batch is safe to
        // acknowledge, so drop it and continue from the stored offset.
        this.safeOffset = parsed;
        this.clearPending();
      } else if (this.safeOffset === undefined || parsed > this.safeOffset) {
        // An older cursor than our candidate (the caller's persist failed):
        // keep the staged batch and replay from the last acknowledged offset.
        this.safeOffset = parsed;
      }
    }

    const updates = await bot.getUpdates({
      offset: this.safeOffset,
      allowed_updates: ['message', 'channel_post'],
      limit: UPDATES_LIMIT,
    });

    this.absorb(updates || []);
    this.expireStaleConnects();
    this.updateCandidateCursor();
  }

  private clearPending(): void {
    this.pending.clear();
    this.handledConnects.clear();
    this.maxUpdateId = undefined;
    this.nextOffset = undefined;
  }

  private absorb(updates: TelegramBot.Update[]): void {
    for (const update of updates) {
      if (
        this.maxUpdateId === undefined ||
        update.update_id > this.maxUpdateId
      ) {
        this.maxUpdateId = update.update_id;
      }
      // Re-reads return the same unacknowledged batch; never re-stage it, and
      // never re-run a connect command that already completed.
      if (
        this.pending.has(update.update_id) ||
        this.handledConnects.has(update.update_id)
      ) {
        continue;
      }

      const message = update.message || update.channel_post;
      if (!message) {
        continue;
      }

      const connect = this.toConnect(message);
      if (connect) {
        this.pending.set(update.update_id, {
          update,
          stagedAt: Date.now(),
          connect,
        });
        continue;
      }

      const reply = this.toReply(message);
      if (reply) {
        this.pending.set(update.update_id, {
          update,
          stagedAt: Date.now(),
          reply,
        });
      }
    }
  }

  private toConnect(message: TelegramBot.Message): ConnectCommand | undefined {
    const match = message.text?.match(CONNECT_COMMAND);
    if (!match || !message.chat?.id) {
      return undefined;
    }
    return { word: match[1] };
  }

  private toReply(message: TelegramBot.Message): SocialCommentUpdate | undefined {
    const replyTo = message.reply_to_message?.message_id;
    const chatId = message.chat?.id;
    if (
      replyTo === undefined ||
      replyTo === null ||
      chatId === undefined ||
      chatId === null
    ) {
      return undefined;
    }
    return {
      // Message ids are per chat: dispatch must match (chat, message id),
      // otherwise a reply to message 42 in another chat lands here too.
      chatPlatformId: String(chatId),
      postPlatformId: String(replyTo),
      comment: {
        platformCommentId: String(message.message_id),
        // Replies straight to a post are top-level; Telegram does not tell us
        // the thread root here, so don't fabricate a comment parent.
        parentPlatformCommentId: undefined,
        author: {
          id: String(message.from?.id || ''),
          name: message.from?.first_name || '',
          username: message.from?.username,
        },
        content: message.text || message.caption || '',
        createdAt: new Date((message.date || 0) * 1000).toISOString(),
        raw: message,
      },
    };
  }

  /**
   * A connect dialog may be closed before its command is polled. Expiring the
   * command keeps a long-dead dialog from pinning the acknowledgement cursor.
   */
  private expireStaleConnects(): void {
    const now = Date.now();
    for (const [updateId, item] of this.pending) {
      if (
        item.connect &&
        !item.connectClaimed &&
        now - item.stagedAt > CONNECT_TTL_MS
      ) {
        item.connectClaimed = true;
        this.handledConnects.add(updateId);
      }
    }
  }

  private updateCandidateCursor(): void {
    if (this.maxUpdateId === undefined) {
      this.nextOffset = undefined;
      return;
    }
    if (this.pending.size === 0) {
      // A batch of updates we do not dispatch (ordinary chat messages) is
      // safe to acknowledge as well.
      this.nextOffset = this.maxUpdateId + 1;
      return;
    }
    const settled = [...this.pending.values()].every(
      (item) =>
        (!item.connect || item.connectClaimed) &&
        (!item.reply || item.replyDelivered)
    );
    this.nextOffset = settled ? this.maxUpdateId + 1 : undefined;
  }
}

const readers = new Map<string, TelegramBotUpdateReader>();

/**
 * Shared per-bot reader. Keyed by the bot token because the Bot API queue (and
 * its offset) belongs to the bot, not to an organization or channel.
 */
export function getTelegramUpdateReader(
  botToken: string
): TelegramBotUpdateReader {
  const key = botToken || '__missing-token__';
  let reader = readers.get(key);
  if (!reader) {
    reader = new TelegramBotUpdateReader();
    readers.set(key, reader);
  }
  return reader;
}

/** Test hook: drop all shared readers so specs start with a clean queue. */
export function resetTelegramUpdateReaders(): void {
  readers.clear();
}
