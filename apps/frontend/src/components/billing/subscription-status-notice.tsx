'use client';

import React from 'react';
import clsx from 'clsx';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export const SubscriptionStatusNotice: React.FC<{
  state: 'grace' | 'payment_failed' | 'ended';
  gracePeriodEndLabel?: string;
  action?: React.ReactNode;
  className?: string;
}> = ({ state, gracePeriodEndLabel, action, className }) => {
  const t = useT();
  const isGrace = state === 'grace';
  const isEnded = state === 'ended';
  const title = isEnded
    ? t('billing_subscription_ended_title', 'Subscription ended')
    : t('billing_payment_failed_title', 'Payment failed');
  const description = isGrace
    ? t(
        'billing_payment_failed_grace',
        'We could not charge your payment method. Update it before {{date}} to keep your plan.',
        { date: gracePeriodEndLabel ?? '' }
      )
    : isEnded
      ? t(
          'billing_subscription_ended_description',
          'Your subscription has ended. Update your payment method or choose a new plan to continue.'
        )
      : t(
          'billing_payment_failed_lapsed',
          'We could not charge your payment method. Update it to restore your plan.'
        );

  return (
    <div
      role="status"
      data-subscription-state={state}
      className={clsx(
        'rounded-[4px] border p-[16px] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-[12px]',
        isGrace
          ? 'bg-amber-500/10 border-amber-500/20'
          : 'bg-red-500/10 border-red-500/20',
        className
      )}
    >
      <div className="flex flex-col gap-[4px] text-start">
        <div
          className={clsx(
            'text-[14px] font-semibold',
            isGrace ? 'text-textColor' : 'text-dangerText'
          )}
        >
          {title}
        </div>
        <div className="text-[13px] text-newTableText">{description}</div>
      </div>
      {action && <div className="flex flex-wrap gap-[10px] shrink-0">{action}</div>}
    </div>
  );
};
