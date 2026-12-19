import type { EmailStatus } from '@postmill-ai/nestjs-libraries/emails/email-adapter.interface';

export const STATUS_PRECEDENCE: Record<EmailStatus, number> = {
  queued: 10,
  sent: 20,
  failed: 25,
  delivered: 30,
  opened: 35,
  clicked: 36,
  bounced: 100,
  complained: 100,
};

export const TERMINAL_NEGATIVES: ReadonlySet<EmailStatus> = new Set([
  'bounced',
  'complained',
]);

// Statuses that must not be overwritten by `incoming`: anything at or above its
// precedence (including both terminal negatives, which rank highest).
export function blockedStatusesFor(incoming: EmailStatus): string[] {
  const incomingRank = STATUS_PRECEDENCE[incoming] ?? -1;
  return Object.keys(STATUS_PRECEDENCE).filter(
    (status) => STATUS_PRECEDENCE[status as EmailStatus] >= incomingRank,
  );
}
