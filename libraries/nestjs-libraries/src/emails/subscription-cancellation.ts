import { SubscriptionTier } from '@prisma/client';

type Translate = (
  key: string,
  defaultValue: string,
  options?: Record<string, string>
) => string;

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]!);

const formatAccessDate = (date: Date, language: string, timezone?: string | null) => {
  try {
    return new Intl.DateTimeFormat(language, {
      dateStyle: 'long',
      timeZone: timezone || 'UTC',
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat(language, {
      dateStyle: 'long',
      timeZone: 'UTC',
    }).format(date);
  }
};

export function renderSubscriptionCancellationEmail(input: {
  t: Translate;
  language: string;
  plan: SubscriptionTier;
  cancelAt: Date;
  timezone?: string | null;
  manageUrl: string;
  feedbackUrl: string;
}) {
  const { t, plan } = input;
  const accessDate = formatAccessDate(input.cancelAt, input.language, input.timezone);
  const subject = t(
    'cancellation_email_subject',
    'Your {{plan}} subscription has been cancelled',
    { plan }
  );
  const paragraphs = [
    t(
      'cancellation_email_no_renewal',
      'Your {{plan}} subscription will not renew, and you will not be charged again.',
      { plan }
    ),
    t('cancellation_email_access_ends', 'Your paid access ends on {{date}}.', {
      date: accessDate,
    }),
    t(
      'cancellation_email_data',
      'Your workspace and saved content will remain in Postmill. When paid access ends, the Starter plan limits apply.'
    ),
    t(
      'cancellation_email_card',
      'Postmill does not store your card details. Any saved payment method remains with your payment provider, where you can manage or remove it.'
    ),
    t(
      'cancellation_email_come_back',
      'To come back, open Subscription settings before your access ends and choose Resume subscription when available, or choose a new plan after it ends.'
    ),
  ];
  const feedback = t('cancellation_email_tell_us_why', 'Tell us why');
  const manage = t('cancellation_email_manage_subscription', 'Manage subscription');
  const html = `${paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join('')}<p><a href="${escapeHtml(input.manageUrl)}">${escapeHtml(manage)}</a></p><p><a href="${escapeHtml(input.feedbackUrl)}">${escapeHtml(feedback)}</a></p>`;

  return { subject, html };
}
