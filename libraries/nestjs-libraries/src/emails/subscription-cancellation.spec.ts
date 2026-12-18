import { describe, expect, it } from 'vitest';
import { renderSubscriptionCancellationEmail } from './subscription-cancellation';

const translations: Record<string, string> = {
  cancellation_email_subject: 'Your {{plan}} subscription has been cancelled',
  cancellation_email_no_renewal: 'Your {{plan}} subscription will not renew, and you will not be charged again.',
  cancellation_email_access_ends: 'Your paid access ends on {{date}}.',
  cancellation_email_data: 'Your workspace and saved content will remain in Postmill. When paid access ends, the Starter plan limits apply.',
  cancellation_email_card: 'Postmill does not store your card details. Any saved payment method remains with your payment provider, where you can manage or remove it.',
  cancellation_email_come_back: 'To come back, open Subscription settings before your access ends and choose Resume subscription when available, or choose a new plan after it ends.',
  cancellation_email_tell_us_why: 'Tell us why',
  cancellation_email_manage_subscription: 'Manage subscription',
};
const t = (key: string, fallback: string, options: Record<string, string> = {}) =>
  Object.entries(options).reduce(
    (text, [name, value]) => text.replace(`{{${name}}}`, value),
    translations[key] || fallback
  );

describe('subscription cancellation email', () => {
  it('contains the plan, access date, retention, card, return and feedback information', () => {
    const email = renderSubscriptionCancellationEmail({
      t,
      language: 'en',
      plan: 'TEAM',
      cancelAt: new Date('2031-01-15T12:00:00Z'),
      timezone: 'UTC',
      manageUrl: 'https://app.test/settings/subscription',
      feedbackUrl: 'https://app.test/settings/subscription?cancellationFeedback=1',
    });

    expect(email.subject).toContain('TEAM');
    expect(email.html).toContain('will not renew');
    expect(email.html).toContain('not be charged again');
    expect(email.html).toContain('January 15, 2031');
    expect(email.html).toContain('Starter plan limits');
    expect(email.html).toContain('does not store your card details');
    expect(email.html).toContain('Resume subscription');
    expect(email.html).toContain('cancellationFeedback=1');
  });

  it('escapes dynamic plan content and falls back to UTC for an invalid timezone', () => {
    const email = renderSubscriptionCancellationEmail({
      t,
      language: 'en',
      plan: '<script>' as any,
      cancelAt: new Date('2031-01-15T12:00:00Z'),
      timezone: 'not/a-zone',
      manageUrl: 'https://app.test/?x=1&y=2',
      feedbackUrl: 'https://app.test/feedback',
    });

    expect(email.html).not.toContain('<script>');
    expect(email.html).toContain('&lt;script&gt;');
    expect(email.html).toContain('January 15, 2031');
    expect(email.html).toContain('x=1&amp;y=2');
  });
});
