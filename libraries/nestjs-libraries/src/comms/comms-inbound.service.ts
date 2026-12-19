import { Injectable, Logger } from '@nestjs/common';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { CommsConfigRepository } from './comms-config.repository';
import { CommsConfigService } from './comms-config.service';
import { CommsLinkRepository } from './comms-link.repository';
import { CommsLinkService } from './comms-link.service';
import { ACCESS_REVOKED_REPLY, CommsAgentActivity } from './comms-agent.activity';
import { CommsConfirmationGate } from '@postmill-ai/nestjs-libraries/chat/tools/comms-confirmation.gate';

export interface CommsInboundEvent {
  configId: string;
  organizationId: string;
  identifier: string;
  externalUserId: string;
  externalChannelId?: string;
  /** True only for a 1:1 message; channel @mentions must not re-point the link. */
  isDirectMessage?: boolean;
  /** Provider-native id to reply under (Slack thread_ts) for a channel mention. */
  replyToMessageId?: string;
  text: string;
  messageId?: string;
}

// "ABCD2345", "link ABCD2345", "/postmill link ABCD2345" — the connect-code
// alphabet has no 0/O/1/I/L. Shared with the platform webhook route, which
// resolves the org for a code claim before enqueueing.
export const CONNECT_CODE_PATTERN =
  /^\/?(?:postmill\s+)?(?:link\s+)?([ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8})$/i;

// A message from an UNLINKED sender that looks like a botched link attempt —
// the word "link"/"postmill", or a code-shaped token (8 chars of the
// connect-code alphabet) that contains at least one digit, so ordinary
// 8-letter words ("thursday", "whatever") don't qualify. Only these get a
// fixed hint reply; everything else from unknown senders stays silent (see
// _handleMessage).
const LINK_ATTEMPT_PATTERN =
  /\b(?:link|postmill)\b|\b(?=[ABCDEFGHJKMNPQRSTUVWXYZ23456789]*\d)[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}\b/i;

const DISABLED_REPLY =
  'Agent chat is disabled for your account. An admin can enable it under Settings → Comms.';

// The chat-app confirmation contract: an outward action parked by the
// CommsConfirmationGate is executed or dropped on the user's literal answer,
// decided here in code — never by the model.
const YES_PATTERN = /^(yes|y|yep|yeah|confirm|approve|ok|okay|go|do it)\b/i;
const NO_PATTERN = /^(no|n|nope|cancel|stop|abort)\b/i;
const CONFIRM_PROMPT = 'Reply YES to confirm or NO to cancel.';

// Sent when an approval could not be delivered in full. Short on purpose: it
// must fit in a single provider message even when a long chunk was the thing
// that was rejected.
const APPROVAL_UNDELIVERED_REPLY =
  "I couldn't deliver that approval here, so I dropped it — nothing was executed and nothing is pending. Ask me again, or make the change in the Postmill web app instead.";

/**
 * Conservative per-message ceiling for chat apps. Discord's 2,000-character
 * limit is the smallest supported one; leave room for the approval prefix and
 * prompt. Longer replies (notably an approval that must show the full post)
 * are delivered as sequential messages instead of being truncated.
 */
export const COMMS_MESSAGE_MAX_CHARS = 1800;

export function splitCommsMessage(
  text: string,
  maxChars = COMMS_MESSAGE_MAX_CHARS,
): string[] {
  if (!text) return [text];
  if (text.length <= maxChars) return [text];

  const chars = Array.from(text);
  if (chars.length <= maxChars) return [text];

  const chunks: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(start + maxChars, chars.length);
    if (end < chars.length) {
      // Prefer a line break so a post or a list stays readable, but never
      // shrink a chunk below half the limit chasing one.
      const minEnd = start + Math.floor(maxChars / 2);
      for (let i = end; i > minEnd; i--) {
        if (chars[i - 1] === '\n') {
          end = i;
          break;
        }
      }
    }
    chunks.push(chars.slice(start, end).join(''));
    start = end;
  }
  return chunks;
}

const LINK_HINT_REPLY =
  "That doesn't look like a valid connect code. Send exactly `link ABCD2345` (the 8-character code from Settings → Comms → your provider → Add link) as a plain message — no @mention or extra words. Codes expire 15 minutes after they are issued.";

@Injectable()
export class CommsInboundService {
  private readonly _logger = new Logger(CommsInboundService.name);

  constructor(
    private _configs: CommsConfigRepository,
    private _configService: CommsConfigService,
    private _links: CommsLinkRepository,
    private _linkService: CommsLinkService,
    private _agentActivity: CommsAgentActivity,
    private _notificationService: NotificationService,
    private _gate: CommsConfirmationGate,
  ) {}

  // Matrix cron support: enabled poll-inbound configs to fan out over.
  listPollConfigs(identifier: string) {
    return this._configs.getEnabledByIdentifier(identifier);
  }

  /**
   * One /sync round for a matrix config: poll from the stored cursor, return
   * the inbound messages and the cursor that becomes valid once those messages
   * are durable. The caller commits the cursor separately — persisting it here
   * would make a crash between polling and emission lose the batch (KAN-1079).
   */
  async pollConfig(orgId: string, configId: string, identifier: string) {
    const adapter = await this._configService.resolveAdapter(orgId, identifier);
    if (!adapter.pollInbound) return { messages: [], nextCursor: undefined };
    const config = await this._configs.getById(configId);
    if (!config || config.organizationId !== orgId) {
      return { messages: [], nextCursor: undefined };
    }
    const result = await adapter.pollInbound(config.syncCursor ?? undefined);
    return {
      messages: result.messages.filter(
        (m) => m.kind === 'message' && m.externalUserId && m.text,
      ),
      nextCursor:
        result.nextCursor && result.nextCursor !== config.syncCursor
          ? result.nextCursor
          : undefined,
    };
  }

  /**
   * Commit the cursor returned by pollConfig. Call only after the batch's
   * inbound events are durably emitted; replaying the old cursor is what makes
   * an interrupted poll recoverable.
   */
  commitSyncCursor(orgId: string, configId: string, nextCursor: string) {
    return this._configs.updateSyncCursor(configId, nextCursor, orgId);
  }

  /**
   * Process one inbound message: connect-code claim, or an agent turn for a
   * linked user. Runs inside the comms-inbound Inngest function. Every path
   * resolves — replies are best-effort and never throw upstream.
   */
  async process(event: CommsInboundEvent): Promise<{ handled: string }> {
    const { organizationId, identifier, externalUserId } = event;

    const trimmed = (event.text || '').trim();
    const codeMatch = trimmed.match(CONNECT_CODE_PATTERN);
    const result = codeMatch
      ? await this._handleClaim(event, codeMatch[1])
      : await this._handleMessage(event, trimmed);
    this._logger.log(
      `comms inbound ${identifier} org=${organizationId} user=${externalUserId} → ${result.handled}`,
    );
    return result;
  }

  private async _handleMessage(
    event: CommsInboundEvent,
    trimmed: string,
  ): Promise<{ handled: string }> {
    const { configId, organizationId, identifier, externalUserId } = event;

    const link = await this._links.getByExternalUser(configId, externalUserId);
    if (!link) {
      // Unknown senders are silently ignored — a reply would let anyone who
      // finds the bot probe it (and spam our API quota). The one exception is
      // a message that looks like a mangled link attempt (an @mention prefix,
      // extra words, a stale code): that is a real user stuck with no feedback,
      // and the fixed hint reveals nothing.
      if (LINK_ATTEMPT_PATTERN.test(trimmed)) {
        await this._reply(event, LINK_HINT_REPLY);
        return { handled: 'link_hint_unknown_sender' };
      }
      return { handled: 'ignored_unknown_sender' };
    }

    // The link row survives membership removal/disable, so it cannot be the
    // only gate: check the live membership before touching the link or
    // starting an agent turn (CommsAgentActivity re-checks as defense in depth).
    if (!(await this._links.isOrgMember(organizationId, link.userId))) {
      await this._reply(event, ACCESS_REVOKED_REPLY);
      return { handled: 'membership_disabled' };
    }

    // Only a DM may re-point the user's notification channel. A channel
    // @mention is answered where it happened (threaded), but persisting that
    // shared channel id would route later personal notifications into it.
    if (
      event.isDirectMessage &&
      event.externalChannelId &&
      event.externalChannelId !== link.externalChannelId
    ) {
      await this._links.setExternalChannelId(link.id, event.externalChannelId);
    }

    if (!link.agentChatEnabled) {
      await this._reply(event, DISABLED_REPLY);
      return { handled: 'agent_disabled' };
    }

    const externalThreadKey = event.externalChannelId ?? externalUserId;
    const threadId = this._agentActivity.threadId(link.id, externalThreadKey);
    const pending = await this._gate.getPending(threadId);
    if (pending) {
      if (YES_PATTERN.test(trimmed)) {
        // Consume BEFORE executing: an Inngest retry of this event must never
        // run the action twice.
        await this._gate.clearPending(threadId);
        const outcome = await this._agentActivity.runConfirmedAction({
          orgId: organizationId,
          userId: link.userId,
          linkId: link.id,
          threadId,
          pending,
        });
        const outcomeText = outcome.ok
          ? this._summarizeResult(pending.toolId, outcome.result)
          : `Sorry — that didn't go through: ${outcome.error}.`;
        // A tool can return an error payload inside a successful call; treat
        // that as a failure for the fallback notice's wording. The action has
        // already run, so if the chat app drops the outcome message (429,
        // outage, token revoked mid-turn) the user must still be told —
        // otherwise they retry a post or a paid media job that already
        // executed. Fall back to a persistent in-app/agent notification.
        const succeeded = outcome.ok && !this._isToolFailure(outcome.result);
        const delivered = await this._reply(event, outcomeText);
        const notified = delivered
          ? false
          : await this._notifyConfirmedOutcome({
              orgId: organizationId,
              userId: link.userId,
              threadId,
              toolId: pending.toolId,
              ok: succeeded,
              outcomeText,
            });
        await this._agentActivity.recordExchange({
          orgId: organizationId,
          threadId,
          userText: trimmed,
          assistantText: `[Confirmed: ${pending.summary}] ${outcomeText}${this._deliveryNote(succeeded, delivered, notified)}`,
        });
        return { handled: outcome.ok ? 'confirmed_action' : 'confirmed_action_failed' };
      }
      if (NO_PATTERN.test(trimmed)) {
        await this._gate.clearPending(threadId);
        const cancelText = 'Cancelled — nothing was done.';
        await this._reply(event, cancelText);
        await this._agentActivity.recordExchange({
          orgId: organizationId,
          threadId,
          userText: trimmed,
          assistantText: `[Cancelled: ${pending.summary}] ${cancelText} No action is pending now.`,
        });
        return { handled: 'cancelled_action' };
      }
      // Anything else: the parked action stays until it expires, and the
      // model is told a confirmation is pending (activity puts it in context).
    }

    const reply = await this._agentActivity.generateReply({
      orgId: organizationId,
      userId: link.userId,
      linkId: link.id,
      externalThreadKey,
      text: trimmed,
    });
    let replyText = reply.text;
    if (reply.pendingConfirmation) {
      // The user must see exactly what will run, not the model's paraphrase
      // (small models skip or reword it). Strip the model's own YES/NO
      // sentence, then append the parked summary + the canonical prompt.
      replyText = replyText.replace(/\s*(please\s+)?reply\s+yes\s+to\s+confirm[^.!\n]*[.!]?/gi, '').trim();
      replyText = `${replyText}\n\nAction: ${reply.pendingConfirmation.summary}\n${CONFIRM_PROMPT}`;
    }
    const delivered = await this._reply(event, replyText);
    if (reply.pendingConfirmation && !delivered) {
      // A partly delivered approval must not stay parked: the user may never
      // have seen the chunk carrying the YES prompt, so a later "ok" would
      // publish text they were never shown. Drop it and tell the user — a
      // silent drop would leave them waiting to confirm an action that is
      // gone. The notice is a single short message, so it can still land when
      // the chunk that failed was the long one.
      await this._gate.clearPending(threadId);
      const noticeDelivered = await this._reply(event, APPROVAL_UNDELIVERED_REPLY);
      // The model's own reply is already in the thread memory; add what the
      // user actually received so the next turn does not still believe a
      // confirmation is pending. If even the short notice failed, say so —
      // otherwise the next turn would assume the user already knows.
      const noticeOutcome = noticeDelivered
        ? 'The user was told to ask again or make the change in the Postmill web app.'
        : 'The user was not notified: the notice could not be sent either. Tell them in your next reply that the approval was dropped and nothing is pending, and that they can ask again or make the change in the Postmill web app.';
      await this._agentActivity.recordExchange({
        orgId: organizationId,
        threadId,
        assistantText: `[Approval not delivered: ${reply.pendingConfirmation.toolId}] Nothing was executed and nothing is pending. ${noticeOutcome}`,
      });
      return { handled: 'agent_reply_undelivered' };
    }
    return { handled: 'agent_reply' };
  }

  /** A successful tool call can still report a failure payload. */
  private _isToolFailure(result: unknown): boolean {
    const r = (result ?? {}) as Record<string, any>;
    return Boolean(r.error || r.errors);
  }

  /** Short, tool-specific outcome line for a confirmed action. */
  private _summarizeResult(toolId: string, result: unknown): string {
    const r = (result ?? {}) as Record<string, any>;
    if (this._isToolFailure(result)) {
      const failure = r.error || r.errors;
      return `Not done — ${typeof failure === 'string' ? failure : JSON.stringify(failure).slice(0, 300)}`;
    }
    switch (toolId) {
      case 'schedulePostTool': {
        const created = Array.isArray(r.output) ? r.output.length : 0;
        return created
          ? `Done — ${created} post(s) created.`
          : 'Done — the post was submitted.';
      }
      case 'deletePost':
        return 'Deleted.';
      case 'approveDraft':
        return 'Approved.';
      case 'reschedulePost':
        return 'Rescheduled.';
      case 'commentReply':
        return `Reply posted${r.platformCommentId ? ` (${r.platformCommentId})` : ''}.`;
      case 'mediaStudioGenerate':
        return r.jobId
          ? `Media job ${r.jobId} started — ask me "is my media job done?" to check on it.`
          : 'Media job started.';
      case 'generateImageTool':
      case 'generateVideoTool':
        return `Done${r.path ? ` — ${r.path}` : r.id ? ` — file ${r.id}` : ''}.`;
      case 'uploadFromUrlTool':
        return `Uploaded${r.path ? ` — ${r.path}` : ''}.`;
      case 'campaignCreate':
        return `Campaign created${r.id ? ` (${r.id})` : ''}.`;
      case 'campaignUpdate':
      case 'campaignTag':
        return 'Campaign updated.';
      case 'brandMemoryReindex':
        return 'Brand memory reindex started.';
      default:
        return 'Done.';
    }
  }

  /**
   * Persistent fallback for a confirmed-action outcome the chat app refused
   * (429, outage, token revoked mid-turn). The action already ran, so a silent
   * result would invite a duplicate post or a paid media job. Best-effort: a
   * notification hiccup must not fail the already-completed action. Returns
   * whether the notice was stored.
   */
  private async _notifyConfirmedOutcome(params: {
    orgId: string;
    userId: string;
    threadId: string;
    toolId: string;
    ok: boolean;
    outcomeText: string;
  }): Promise<boolean> {
    const { orgId, userId, threadId, toolId, ok, outcomeText } = params;
    try {
      const result = await this._notificationService.notify({
        orgId,
        category: 'agent',
        title: ok ? 'Chat action completed' : 'Chat action failed',
        message: ok
          ? `The action you confirmed in chat completed, but the chat reply could not be delivered. ${outcomeText}`
          : `The action you confirmed in chat did not go through, and the chat reply could not be delivered. ${outcomeText}`,
        link: `/agents/${threadId}`,
        metadata: { threadId, toolId },
        // The chat app just rejected a message; don't echo the notice there.
        // Address the in-app row to the linked user only — this is personal
        // action outcome, not an org-wide notice.
        targetUserIds: [userId],
        inAppTargetUserId: userId,
        // This is a transactional receipt for an action the user just
        // confirmed, so it must not be silenced by the default-off `agent`
        // category. Force ONLY the in-app bucket; email, push and comms stay
        // off. `notify` reports whether the row was actually stored — a user
        // who is not an active member still gets no row.
        override: true,
        channels: { inApp: true, email: false, push: false, comms: false },
      });
      return result.inApp;
    } catch (err) {
      this._logger.warn(
        `Confirmed action notification failed (org=${orgId}, thread=${threadId}): ${(err as Error).message}`,
      );
      return false;
    }
  }

  /**
   * Thread-memory suffix telling the model what the user actually received for
   * a confirmed action, so the next turn does not assume a chat message landed
   * when it did not.
   */
  private _deliveryNote(ok: boolean, delivered: boolean, notified: boolean): string {
    if (delivered) return '';
    if (notified) {
      return ' The chat message could not be delivered; an in-app notification was sent instead.';
    }
    return ` The user was not notified: neither the chat message nor the in-app notification could be delivered. Tell them in your next reply that the action ${ok ? 'completed and they should not retry it' : 'did not go through'}.`;
  }

  private async _handleClaim(
    event: CommsInboundEvent,
    code: string,
  ): Promise<{ handled: string }> {
    const adapter = await this._configService.resolveAdapter(
      event.organizationId,
      event.identifier,
    );
    const identity: { displayName?: string } =
      (await adapter.fetchIdentity?.(event.externalUserId).catch(() => ({}))) ?? {};
    const link = await this._linkService.claimCode(event.configId, code, {
      externalUserId: event.externalUserId,
      externalDisplayName: identity?.displayName,
      // A claim in a shared channel must not become the notification channel.
      externalChannelId: event.isDirectMessage
        ? event.externalChannelId
        : undefined,
    });
    if (!link) {
      await this._reply(event, 'That connect code is invalid or has expired. Ask your admin for a new one.');
      return { handled: 'claim_failed' };
    }

    await this._reply(
      event,
      "✅ You're linked! You can now chat with your Postmill agent here and receive your notifications.",
    );
    // Surface the claim to the linked Postmill user so a mis-delivered code is
    // noticed (in-app; comms delivery would just echo into the same chat).
    try {
      await this._notificationService.notify({
        orgId: event.organizationId,
        category: 'channels',
        title: 'Comms account linked',
        message: `Your ${event.identifier} account${identity?.displayName ? ` (${identity.displayName})` : ''} was linked for agent chat and notifications.`,
        targetUserIds: [link.userId],
        inAppTargetUserId: link.userId,
        channels: { comms: false },
      });
    } catch (err) {
      this._logger.warn(
        `Link-claimed notification failed (org=${event.organizationId}): ${(err as Error).message}`,
      );
    }
    return { handled: 'claimed' };
  }

  /** True when the chat app accepted the message. Never throws upstream. */
  private async _reply(
    event: CommsInboundEvent,
    text: string,
  ): Promise<boolean> {
    try {
      const adapter = await this._configService.resolveAdapter(
        event.organizationId,
        event.identifier,
      );
      // Approving a long post must show all of it. Send the full text in
      // provider-safe chunks instead of letting the adapter reject the
      // message (or truncating what the user is asked to approve).
      for (const chunk of splitCommsMessage(text)) {
        await adapter.sendDirectMessage({
          externalUserId: event.externalUserId,
          externalChannelId: event.externalChannelId,
          replyToMessageId: event.replyToMessageId,
          text: chunk,
        });
      }
      return true;
    } catch (err) {
      this._logger.warn(
        `Comms reply failed (org=${event.organizationId}, provider=${event.identifier}): ${(err as Error).message}`,
      );
      return false;
    }
  }
}
