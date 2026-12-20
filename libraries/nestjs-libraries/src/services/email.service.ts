import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { EmailAdapterRegistry } from '@postmill-ai/nestjs-libraries/emails/email-adapter.registry';
import { EmailLogService } from '@postmill-ai/nestjs-libraries/database/prisma/emails/email-log.service';
import type { EmailSendResult } from '@postmill-ai/nestjs-libraries/emails/email-adapter.interface';
import { escapeHtml } from '@postmill-ai/nestjs-libraries/utils/escape.html';
import {
  inngest,
  isInngestEnabled,
} from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { isPlaceholderLoginEmail } from '@postmill-ai/nestjs-libraries/database/prisma/users/email-verification';

export type EmailEnqueueResult =
  | { status: 'queued' }
  | { status: 'skipped'; reason: string };

@Injectable()
export class EmailService {
  private readonly _logger = new Logger(EmailService.name);

  constructor(
    private _registry: EmailAdapterRegistry,
    private _emailLogService: EmailLogService,
  ) {}

  /**
   * True only when the complete delivery path is available: a configured
   * adapter, a sender identity, and the Inngest queue. Callers use this to
   * decide whether email-dependent flows (notably LOCAL account activation)
   * can rely on mail actually being sent. Unset/unknown EMAIL_PROVIDER,
   * missing EMAIL_FROM_* or a disabled Inngest queue all mean "email is off".
   */
  hasProvider() {
    return this._deliveryUnavailableReason() === null;
  }

  private _deliveryUnavailableReason(): string | null {
    const adapter = this._registry.getActiveAdapter();
    if (adapter.name === 'empty' || !adapter.isConfigured()) {
      return 'email provider is not configured';
    }

    if (!process.env.EMAIL_FROM_ADDRESS || !process.env.EMAIL_FROM_NAME) {
      return 'EMAIL_FROM_ADDRESS / EMAIL_FROM_NAME are not set';
    }

    if (!isInngestEnabled()) {
      return 'Inngest is disabled';
    }

    return null;
  }

  async sendEmail(
    to: string,
    subject: string,
    html: string,
    addTo: 'top' | 'bottom',
    replyTo?: string,
    // Callers that own a durable batch can pass a stable id so retries are
    // deduplicated even after the default minute bucket changes.
    eventId?: string,
  ): Promise<EmailEnqueueResult> {
    const unavailableReason = this._deliveryUnavailableReason();
    if (unavailableReason) {
      this._logger.debug(`Skipping email/send event — ${unavailableReason}`);
      return { status: 'skipped', reason: unavailableReason };
    }

    // D3: deterministic id so a retried enqueue is deduplicated at the event
    // layer (matches the `post_${postId}` / `autopost-${id}` pattern). Bucketed
    // to the minute so legitimately re-sent identical mail later still goes out.
    // The body (html) is part of the digest so two DISTINCT same-minute mails with
    // an identical to+subject but different content — e.g. two password-reset
    // requests with rotated tokens — are NOT collapsed into one.
    const bucket = Math.floor(Date.now() / 60_000);
    const digest = createHash('sha256')
      .update(`${to}:${subject}:${html}`)
      .digest('hex')
      .slice(0, 32);

    await inngest.send({
      id: eventId ?? `email_${digest}_${bucket}`,
      name: 'email/send',
      data: { to, subject, html, replyTo, addTo },
    });

    return { status: 'queued' };
  }

  async sendEmailSync(
    to: string,
    subject: string,
    html: string,
    replyTo?: string,
    campaign?: {
      campaignId: string;
      text?: string;
      notificationPreferences?: { before: string; link: string; after: string };
    },
    /**
     * Stable key for the logical delivery, supplied by the caller when the
     * same email can be attempted more than once (e.g. the Inngest event id,
     * which survives step retries). Falls back to the log row id.
     */
    deliveryKey?: string,
  ): Promise<{ status: 'sent' | 'skipped'; logId: string } | undefined> {
    // Placeholder login addresses (wallet/Farcaster ids without `@` and
    // synthetic `*.login.postmill.local` addresses) can never be delivered.
    if (isPlaceholderLoginEmail(to)) {
      return;
    }

    if (!process.env.EMAIL_FROM_ADDRESS || !process.env.EMAIL_FROM_NAME) {
      this._logger.warn('Email sender information not found in environment variables');
      return;
    }

    const preferences = campaign?.notificationPreferences ?? {
      before: 'You can change your notification preferences in your ',
      link: 'account settings.',
      after: '',
    };
    const preferencesUrl = `${process.env.FRONTEND_URL}/user/me/notifications`;
    const modifiedHtml = `
    <div style="
        background: linear-gradient(to bottom right, #e6f2ff, #f0e6ff);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 2rem;
    ">
        <div style="
            background-color: rgba(255, 255, 255, 0.9);
            backdrop-filter: blur(4px);
            border-radius: 0.5rem;
            box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04);
            max-width: 48rem;
            width: 100%;
            padding: 2rem;
        ">
            <h1 style="
                font-size: 1.875rem;
                font-weight: bold;
                margin-bottom: 1.5rem;
                text-align: left;
                color: #1f2937;
            ">${escapeHtml(subject)}</h1>
            
            <div style="
                margin-bottom: 2rem;
                color: #374151;
            ">
                ${html}
            </div>
            
            <div style="
                display: flex;
                align-items: center;
                border-top: 1px solid #e5e7eb;
                padding-top: 1.5rem;
            ">
                <div>
                    <h2 style="
                        font-size: 1.25rem;
                        font-weight: 600;
                        color: #1f2937;
                        margin: 0;
                    ">${process.env.EMAIL_FROM_NAME}</h2>
                    <div style="font-size: 12px">
                      ${preferences.before}<a href="${preferencesUrl}">${preferences.link}</a>${preferences.after}
                     </div>
                </div>
            </div>
        </div>
    </div>
    `;
    const modifiedText = campaign?.text
      ? `${campaign.text}\n\n${preferences.before}${preferences.link} ${preferencesUrl}${preferences.after}`
      : undefined;

    const adapter = this._registry.getActiveAdapter();
    const logData = {
      provider: adapter.name,
      toAddress: to,
      fromAddress: process.env.EMAIL_FROM_ADDRESS!,
      subject,
      replyTo,
      campaignId: campaign?.campaignId,
    };
    const claim = campaign
      ? await this._emailLogService.claimCampaignLog({
          ...logData,
          campaignId: campaign.campaignId,
        })
      : undefined;
    const log = claim?.log ?? (await this._emailLogService.createLog(logData));
    if (claim && !claim.claimed) {
      return { status: 'skipped', logId: log.id };
    }

    // A stable provider idempotency key guards the whole logical delivery:
    // in-band retries reuse the same log row, and outer Inngest step retries
    // reuse the caller-supplied delivery key (the event id).
    const idempotencyKey = `postmill-${deliveryKey ?? log.id}`;
    const sendParams = {
      to,
      subject,
      html: modifiedHtml,
      fromName: process.env.EMAIL_FROM_NAME!,
      fromAddress: process.env.EMAIL_FROM_ADDRESS!,
      replyTo,
      ...(modifiedText ? { text: modifiedText } : {}),
      idempotencyKey,
    };

    // NOTIF-08: retry any provider error up to 3 times so transient failures
    // surface to Inngest for step-level retry. Business-level rejections are
    // still terminal once the attempts are exhausted.
    let lastErr: unknown;
    let result: EmailSendResult | undefined;
    let acknowledged = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        result = await adapter.send(sendParams);
        acknowledged = true;
        break;
      } catch (err) {
        lastErr = err;
        const errorMsg = (err as Error)?.message || 'Unknown error';
        this._logger.warn(
          `Email attempt ${attempt + 1}/3 failed for recipient ${this._redactedId(to)}: ${errorMsg}`,
        );
        if (attempt < 2) {
          await timer(700);
        }
      }
    }

    if (!acknowledged) {
      const errorMsg = (lastErr as Error)?.message || 'Unknown error';
      this._logger.warn(`Email failed after 3 attempts for recipient ${this._redactedId(to)}: ${errorMsg}`);
      try {
        await this._emailLogService.markFailed(log.id, errorMsg, log.organizationId ?? null);
      } catch (logErr) {
        this._logger.warn(
          `Could not mark email log ${log.id} as failed: ${(logErr as Error)?.message || 'Unknown error'}`,
        );
      }
      throw lastErr;
    }

    // The provider has acknowledged the message. Bookkeeping happens strictly
    // after the send and never feeds back into the send retry loop: a failed
    // markSent would otherwise re-deliver an email the provider already
    // accepted. Keep the write retryable and record the provider id so a
    // permanently failed update can still be reconciled.
    // A missing provider message id is stored as NULL rather than a synthetic
    // sentinel so separate deliveries to the same recipient cannot collide on
    // the unique delivery identity.
    const marked = await this._markSentWithRetry(
      log.id,
      result?.providerMessageId ?? null,
      log.organizationId ?? null,
    );
    return { status: 'sent', logId: marked?.id ?? log.id };
  }

  private async _markSentWithRetry(
    logId: string,
    providerMessageId: string | null,
    organizationId: string | null,
  ): Promise<{ id: string } | undefined> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this._emailLogService.markSent(
          logId,
          providerMessageId,
          organizationId,
        );
      } catch (err) {
        const errorMsg = (err as Error)?.message || 'Unknown error';
        if (attempt === 2) {
          this._logger.error(
            `Email ${providerMessageId ?? '(no provider id)'} was accepted by the provider, but delivery log ${logId} could not be updated after 3 attempts: ${errorMsg}. Do not re-send; reconcile the log from the provider message id.`,
          );
          return undefined;
        }
        this._logger.warn(
          `Delivery log ${logId} update failed (attempt ${attempt + 1}/3): ${errorMsg}`,
        );
        await timer(700);
      }
    }
  }

  private _redactedId(to: string): string {
    return createHash('sha256').update(to).digest('hex').slice(0, 12);
  }
}
