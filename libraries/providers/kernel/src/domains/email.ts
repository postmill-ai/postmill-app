export type EmailStatus =
  | 'queued'
  | 'sent'
  | 'failed'
  | 'delivered'
  | 'bounced'
  | 'complained'
  | 'opened'
  | 'clicked';

export interface EmailSendParams {
  to: string;
  subject: string;
  html: string;
  fromName: string;
  fromAddress: string;
  replyTo?: string;
  text?: string;
  idempotencyKey?: string;
}

export interface EmailSendResult {
  providerMessageId?: string;
}

export interface EmailWebhookEvent {
  providerMessageId?: string;
  recipient?: string;
  status: EmailStatus;
  occurredAt: Date;
}

export interface EmailAdapterCapabilities {
  webhooks: boolean;
  openTracking: boolean;
  clickTracking: boolean;
}

export interface EmailCapability {
  name: string;
  capabilities: EmailAdapterCapabilities;
  requiredEnvKeys: string[];
  isConfigured(): boolean;
  send(params: EmailSendParams): Promise<EmailSendResult>;
  verifyWebhook?(rawBody: Buffer, headers: Record<string, string | undefined>): boolean | Promise<boolean>;
  /**
   * Release a replay-protection claim made by `verifyWebhook` when processing
   * the parsed events throws, so the provider's retry of a failed delivery is
   * not rejected as a replay. Only adapters that claim tokens implement this.
   */
  releaseWebhook?(rawBody: Buffer, headers: Record<string, string | undefined>): void | Promise<void>;
  parseWebhook?(rawBody: Buffer, headers: Record<string, string | undefined>): EmailWebhookEvent[];
}
