import TelegramBot from 'node-telegram-bot-api';
import { SocialCommentUpdate } from '@postmill-ai/provider-kernel';

// A `/connect <word>` command must be handled by the connect dialog, never by
// the comment drain. The word is generated per dialog, so an old command is
// harmless once it expires.
const CONNECT_COMMAND = /^\/connect\s+(\S+)\s*$/;
// An unclaimed `/connect <word>` may only hold back the bot-wide
// acknowledgement cursor for a few seconds — long enough for the dialog's 2s
// poll to claim its own command, but short enough that anyone spamming a
// shared bot with `/connect x` cannot pin every org on it to the same page.
const CONNECT_TTL_MS = 5 * 1000;
// A /connect a dialog already claimed and then released after a handler failure
// is reclaimable by that dialog's retry; give it its own bounded window so it
// is not discarded right when the unclaimed cap elapses, without letting a
// released command pin the shared queue indefinitely.
const CONNECT_RELEASE_TTL_MS = 60 * 1000;
const UPDATES_LIMIT = 100;
// A single connect poll reads at most this many pages so a long backlog cannot
// hold the request open forever; the next poll continues from the last page.
// Telegram keeps updates for 24 hours, so a backlog is always finite.
const MAX_PAGES_PER_POLL = 5;

interface ConnectCommand {
  word: string;
}

interface StagedUpdate {
  update: TelegramBot.Update;
  stagedAt: number;
  connect?: ConnectCommand;
  reply?: SocialCommentUpdate;
  connectClaimed?: boolean;
  connectReleased?: boolean;
  replyDelivered?: boolean;
  replyPersisted?: boolean;
}

export interface StagedRepliesBatch {
  updates: SocialCommentUpdate[];
  nextCursor?: string;
}

export interface UpdateReaderPollOptions {
  /**
   * Keep reading further pages while the current one can be acknowledged.
   * The connect poll sets this so a `/connect` behind a backlog of updates is
   * reached; comment sync reads exactly one page per drain.
   */
  drainPages?: boolean;
  /**
   * Persist staged replies before their page is acknowledged. The connect poll
   * provides the comment-sync write path here: reading past a page of replies
   * acknowledges them to Telegram, so they must be written before the poll
   * moves on. This sink is the replies' final consumer — it dispatches their
   * `comment.new` webhooks too, because the stored cursor it writes then skips
   * them in every later drain. A caller without this option stops at a page
   * that stages replies and persists them itself via `takeReplies`.
   */
  persistReplies?: (batch: StagedRepliesBatch) => Promise<void>;
  /**
   * The durable (Redis) cursor to resume from. The connect poll does not keep
   * its own echoed cursor any more, so this is how a new process or replica
   * picks up where the last stored drain stopped.
   */
  cursor?: string;
  /** Optional transport hook so the adapter can self-heal its own comms webhook. */
  getUpdates?: (
    params: Parameters<TelegramBot['getUpdates']>[0]
  ) => Promise<TelegramBot.Update[]>;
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
 * - It only advances the offset when nothing staged in that range can be lost:
 *   every connect is claimed or expired and every reply has been persisted
 *   through the caller's sink (or nothing was staged at all).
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

  poll(
    bot: TelegramBot,
    cursor?: string,
    options: UpdateReaderPollOptions = {}
  ): Promise<void> {
    const run = this.queue.then(() => this._poll(bot, cursor, options));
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
        item.connectReleased = false;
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
    item.connectReleased = true;
    // Restart the expiry clock from the release so the doomed unclaimed cap
    // does not discard a command the dialog is about to retry.
    item.stagedAt = Date.now();
    this.handledConnects.delete(updateId);
    this.updateCandidateCursor();
  }

  /**
   * Every reply currently staged that has not been persisted yet. The items
   * stay staged until the caller persists them and its stored cursor comes
   * back, so a failed sync replays the batch instead of losing it. Replies a
   * sink already persisted are skipped: that sink was their final consumer
   * and dispatched their webhooks, so returning them again would write and
   * notify twice.
   */
  takeReplies(): StagedRepliesBatch {
    const updates: SocialCommentUpdate[] = [];
    for (const item of this.pending.values()) {
      if (item.reply && !item.replyPersisted) {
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

  /** Mark the replies returned by the last `takeReplies` as durably stored. */
  confirmRepliesPersisted(): void {
    for (const item of this.pending.values()) {
      if (item.reply && item.replyDelivered) {
        item.replyPersisted = true;
      }
    }
    this.updateCandidateCursor();
  }

  private async _poll(
    bot: TelegramBot,
    cursor?: string,
    options: UpdateReaderPollOptions = {}
  ): Promise<void> {
    this.applyCursor(cursor);

    const fetchUpdates =
      options.getUpdates ??
      ((params: Parameters<TelegramBot['getUpdates']>[0]) =>
        bot.getUpdates(params));
    for (let page = 0; page < MAX_PAGES_PER_POLL; page++) {
      const updates = await fetchUpdates({
        offset: this.safeOffset,
        allowed_updates: ['message', 'channel_post'],
        limit: UPDATES_LIMIT,
      });
      const received = updates || [];

      this.absorb(received);
      this.expireStaleConnects();
      this.updateCandidateCursor();

      // Only the connect poll pages ahead. An empty page is the end of the
      // queue; a shorter page is the last one and can still be acknowledged
      // for the same reason any other page can.
      if (!options.drainPages || received.length === 0) {
        break;
      }

      // A page that staged replies can only be acknowledged once they are
      // persisted. A connect poll that was given a sink does that here; a
      // caller without one stops and handles the batch itself.
      const batch = this.takeReplies();
      if (batch.updates.length > 0 && !options.persistReplies) {
        break;
      }
      if (
        options.persistReplies &&
        (batch.updates.length > 0 || batch.nextCursor !== undefined)
      ) {
        await options.persistReplies(batch);
        this.confirmRepliesPersisted();
      }

      // An unclaimed connect (or a reply without a sink) pins this page.
      if (!this.everyStagedUpdateAcknowledged()) {
        break;
      }
      if (this.nextOffset === undefined) {
        break;
      }
      this.safeOffset = this.nextOffset;
    }
  }

  private applyCursor(cursor?: string): void {
    const parsed = cursor ? parseInt(cursor, 10) : undefined;
    if (parsed === undefined || !Number.isFinite(parsed)) {
      return;
    }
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
  private toReply(message: TelegramBot.Message): SocialCommentUpdate | undefined {
    const replyTo = message.reply_to_message;
    if (!replyTo) {
      return undefined;
    }
    let target: { chatPlatformId: string; postPlatformId: string } | undefined;
    if (replyTo.is_automatic_forward === true) {
      const origin = (replyTo as any).forward_origin;
      const channelId =
        origin?.type === 'channel'
          ? origin.chat?.id
          : replyTo.forward_from_chat?.id;
      const channelMessageId =
        origin?.type === 'channel'
          ? origin.message_id
          : replyTo.forward_from_message_id;
      if (channelId != null && channelMessageId != null) {
        target = {
          chatPlatformId: String(channelId),
          postPlatformId: String(channelMessageId),
        };
      }
    }
    if (!target) {
      const chatId = replyTo.chat?.id ?? message.chat?.id;
      const replyToId = replyTo.message_id;
      if (
        replyToId === undefined ||
        replyToId === null ||
        chatId === undefined ||
        chatId === null
      ) {
        return undefined;
      }
      target = {
        chatPlatformId: String(chatId),
        postPlatformId: String(replyToId),
      };
    }
    return {
      // Message ids are per chat: dispatch must match (chat, message id),
      // otherwise a reply to message 42 in another chat lands here too.
      ...target,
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
   * A connect dialog may be closed before its command is polled, or a message
   * may name a word no dialog is waiting for. Expiring the command after a few
   * seconds keeps an unclaimed connect from pinning the acknowledgement cursor
   * and blocking every later update on the bot's shared queue.
   */
  private expireStaleConnects(): void {
    const now = Date.now();
    for (const [updateId, item] of this.pending) {
      if (!item.connect || item.connectClaimed) {
        continue;
      }
      const ttl = item.connectReleased
        ? CONNECT_RELEASE_TTL_MS
        : CONNECT_TTL_MS;
      if (now - item.stagedAt >= ttl) {
        item.connectClaimed = true;
        this.handledConnects.add(updateId);
      }
    }
  }

  /**
   * Nothing read so far can be lost by acknowledging the page: every connect
   * is claimed or expired and every reply has been persisted by a sink.
   */
  private everyStagedUpdateAcknowledged(): boolean {
    for (const item of this.pending.values()) {
      if (item.connect && !item.connectClaimed) {
        return false;
      }
      if (item.reply && !item.replyPersisted) {
        return false;
      }
    }
    return true;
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
