'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { updateUserSelfTier } from '@postmill-ai/frontend/components/layout/user-self.cache';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import {
  ADDONS,
  pricing,
  type AddonType,
  type PlanInterface,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { useSWRConfig } from 'swr';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useDecisionModal } from '@postmill-ai/frontend/components/layout/new-modal';
import { useCancellationFeedbackModal } from '@postmill-ai/frontend/components/billing/cancellation-feedback';
import { useBillingConfig } from '@postmill-ai/frontend/components/billing/use-billing-config';
import { BillingContact } from '@postmill-ai/frontend/components/billing/billing-contact';
import { billingErrorMessage } from '@postmill-ai/frontend/components/billing/billing-error';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import {
  SUBSCRIPTION_CONFIRMATION_RETRY_MS,
  SUBSCRIPTION_CONFIRMATION_TIMEOUT_MS,
  SUBSCRIPTION_KEY,
  SUBSCRIPTION_WEBHOOK_SETTLE_MS,
  USAGE_KEY,
  refreshSubscriptionData,
  useSubscription,
  useSubscriptionUsage,
  type SubscriptionTier,
  type UsageData,
  type UsageLimits,
} from '@postmill-ai/frontend/components/settings/subscription/use-subscription';
import { SubscriptionStatusNotice } from '@postmill-ai/frontend/components/billing/subscription-status-notice';
import {
  getSubscriptionLifecycleState,
  isCancelScheduled,
  isSubscriptionLapsed,
} from '@postmill-ai/frontend/components/billing/subscription-lifecycle';
import type { Subscription } from '@prisma/client';

// Browser-safe mirrors of the server-side ADDON_* env vars. Every var must be
// its own static `process.env.NEXT_PUBLIC_...` reference so Next can inline it —
// never call `addonPackSize()`/`addonPriceCents()` client-side (dynamic env reads
// silently return defaults in the browser).
const envNum = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const ADDON_PACK_SIZES: Record<AddonType, number> = {
  storage: envNum(process.env.NEXT_PUBLIC_ADDON_STORAGE_GB_PER_PACK, 25),
  video_exports: envNum(process.env.NEXT_PUBLIC_ADDON_VIDEO_EXPORTS_PER_PACK, 50),
  channels: envNum(process.env.NEXT_PUBLIC_ADDON_CHANNELS_PER_PACK, 5),
  team_seats: envNum(process.env.NEXT_PUBLIC_ADDON_TEAM_SEATS_PER_PACK, 5),
  posts: envNum(process.env.NEXT_PUBLIC_ADDON_POSTS_PER_PACK, 500),
  brand_kits: envNum(process.env.NEXT_PUBLIC_ADDON_BRAND_KITS_PER_PACK, 5),
  webhooks: envNum(process.env.NEXT_PUBLIC_ADDON_WEBHOOKS_PER_PACK, 10),
  competitors: envNum(process.env.NEXT_PUBLIC_ADDON_COMPETITORS_PER_PACK, 10),
};

const ADDON_PRICE_CENTS: Record<AddonType, number> = {
  storage: envNum(process.env.NEXT_PUBLIC_ADDON_STORAGE_PRICE_CENTS, 1900),
  video_exports: envNum(process.env.NEXT_PUBLIC_ADDON_VIDEO_EXPORTS_PRICE_CENTS, 1900),
  channels: envNum(process.env.NEXT_PUBLIC_ADDON_CHANNELS_PRICE_CENTS, 1900),
  team_seats: envNum(process.env.NEXT_PUBLIC_ADDON_TEAM_SEATS_PRICE_CENTS, 1500),
  posts: envNum(process.env.NEXT_PUBLIC_ADDON_POSTS_PRICE_CENTS, 900),
  brand_kits: envNum(process.env.NEXT_PUBLIC_ADDON_BRAND_KITS_PRICE_CENTS, 900),
  webhooks: envNum(process.env.NEXT_PUBLIC_ADDON_WEBHOOKS_PRICE_CENTS, 900),
  competitors: envNum(process.env.NEXT_PUBLIC_ADDON_COMPETITORS_PRICE_CENTS, 900),
};

const formatAddonPrice = (cents: number) =>
  (cents / 100).toLocaleString(undefined, { maximumFractionDigits: 2 });

// [i18n key, fallback] pairs; `amountParam` names the pack-size interpolation
// placeholder used by the description fallback.
const ADDON_COPY: Record<
  AddonType,
  { title: [string, string]; description: [string, string]; amountParam: 'gb' | 'count' }
> = {
  storage: {
    title: ['extra_storage', 'Extra storage'],
    description: [
      'extra_storage_description',
      '+{{gb}} GB per pack for ${{price}}/mo',
    ],
    amountParam: 'gb',
  },
  video_exports: {
    title: ['extra_video_exports', 'Extra video exports'],
    description: [
      'extra_video_exports_description',
      '+{{count}} exports per pack for ${{price}}/mo',
    ],
    amountParam: 'count',
  },
  channels: {
    title: ['extra_channels', 'Extra channels'],
    description: [
      'extra_channels_description',
      '+{{count}} channels per pack for ${{price}}/mo',
    ],
    amountParam: 'count',
  },
  team_seats: {
    title: ['extra_team_seats', 'Extra team seats'],
    description: [
      'extra_team_seats_description',
      '+{{count}} team seats per pack for ${{price}}/mo',
    ],
    amountParam: 'count',
  },
  posts: {
    title: ['extra_posts', 'Extra posts'],
    description: [
      'extra_posts_description',
      '+{{count}} posts per pack for ${{price}}/mo',
    ],
    amountParam: 'count',
  },
  brand_kits: {
    title: ['extra_brand_kits', 'Extra brand kits'],
    description: [
      'extra_brand_kits_description',
      '+{{count}} brand kits per pack for ${{price}}/mo',
    ],
    amountParam: 'count',
  },
  webhooks: {
    title: ['extra_webhooks', 'Extra webhooks'],
    description: [
      'extra_webhooks_description',
      '+{{count}} webhooks per pack for ${{price}}/mo',
    ],
    amountParam: 'count',
  },
  competitors: {
    title: ['extra_competitors', 'Extra competitors'],
    description: [
      'extra_competitors_description',
      '+{{count}} competitors per pack for ${{price}}/mo',
    ],
    amountParam: 'count',
  },
};

const TIER_ORDER: SubscriptionTier[] = ['STARTER', 'PRO', 'TEAM', 'AGENCY'];

const tierRank = (tier?: string | null) =>
  TIER_ORDER.indexOf((tier as SubscriptionTier) ?? 'STARTER');

const formatDate = (value: string | Date | null | undefined) => {
  if (!value) return '';
  return formatDateForLanguage(newDayjs(value), 'D MMM, YYYY');
};

const bytesToGb = (bytes: number) => bytes / 1024 / 1024 / 1024;

interface UsageBarProps {
  label: string;
  used: number;
  limit: number;
  unit?: string;
  unlimited?: boolean;
}

const UsageBar: React.FC<UsageBarProps> = ({
  label,
  used,
  limit,
  unit = '',
  unlimited,
}) => {
  // 1000000 is the pricing.ts "effectively unlimited" sentinel — render it as
  // Unlimited rather than a literal "75 / 1,000,000" bar.
  const isUnlimited = unlimited || limit >= 1000000;
  const pct = limit > 0 && !isUnlimited ? Math.min(100, (used / limit) * 100) : 0;
  const color =
    pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-btnPrimary';

  return (
    <div className="flex flex-col gap-[4px]">
      <div className="flex justify-between text-[13px]">
        <span className="text-textColor">{label}</span>
        <span className="text-newTableText">
          {isUnlimited ? (
            'Unlimited'
          ) : limit > 0 ? (
            <>
              {used.toLocaleString(undefined, { maximumFractionDigits: 1 })}
              {unit} / {limit.toLocaleString(undefined, { maximumFractionDigits: 1 })}
              {unit}
            </>
          ) : (
            // Zero cap (e.g. STARTER brand kits) — show usage, not "0 / 0".
            <>
              {used.toLocaleString(undefined, { maximumFractionDigits: 1 })}
              {unit}
            </>
          )}
        </span>
      </div>
      {!isUnlimited && limit > 0 && (
        <div className="h-[6px] w-full rounded-full bg-newTableBorder overflow-hidden">
          <div className={`h-full ${color} transition-all`} style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
};

const PlanCard: React.FC<{
  tier: SubscriptionTier;
  plan: PlanInterface;
  period: 'MONTHLY' | 'YEARLY';
  isCurrent: boolean;
  isSelected: boolean;
  disabled?: boolean;
  onSelect: () => void;
}> = ({ tier, plan, period, isCurrent, isSelected, disabled, onSelect }) => {
  const t = useT();
  const price = period === 'YEARLY' ? plan.year_price : plan.month_price;
  const periodLabel =
    period === 'YEARLY'
      ? t('billing_slash_year', '/year')
      : t('billing_slash_month', '/month');

  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled || isCurrent}
      className={clsx(
        'flex-1 text-start bg-newBgColorInner border rounded-[4px] p-[16px] flex flex-col gap-[8px] transition-all',
        isSelected
          ? 'border-btnPrimary ring-1 ring-btnPrimary'
          : 'border-newTableBorder hover:border-newTableText',
        (disabled || isCurrent) && 'opacity-60 cursor-not-allowed'
      )}
    >
      <div className="flex items-center justify-between">
        <span className="text-[14px] font-semibold text-textColor">{tier}</span>
        {isCurrent && (
          <span className="text-[11px] font-medium px-[6px] py-[2px] rounded-full bg-btnPrimary/10 text-btnPrimaryAccent">
            {t('billing_current_plan', 'Current')}
          </span>
        )}
      </div>
      <div className="flex items-baseline gap-[4px]">
        <span className="text-[28px] font-semibold text-textColor">${price}</span>
        <span className="text-[13px] text-newTableText">{periodLabel}</span>
      </div>
      <div className="text-[12px] text-newTableText">
        {plan.channel} {t('channels', 'channels')} · {plan.video_exports}{' '}
        {t('video_exports_label', 'exports')} · {plan.storage_gb}{' '}
        {t('storage_gb_label', 'GB storage')}
      </div>
    </button>
  );
};

const Stepper: React.FC<{
  value: number;
  min?: number;
  max?: number;
  onChange: (value: number) => void;
  disabled?: boolean;
}> = ({ value, min = 1, max = 99, onChange, disabled }) => {
  return (
    <div className="flex items-center gap-[8px]">
      <button
        type="button"
        disabled={disabled || value <= min}
        onClick={() => onChange(Math.max(min, value - 1))}
        className="w-[32px] h-[32px] flex items-center justify-center rounded-[6px] bg-newBgColor border border-newTableBorder text-textColor disabled:opacity-40"
      >
        −
      </button>
      <span className="w-[40px] text-center text-[14px] text-textColor">{value}</span>
      <button
        type="button"
        disabled={disabled || value >= max}
        onClick={() => onChange(Math.min(max, value + 1))}
        className="w-[32px] h-[32px] flex items-center justify-center rounded-[6px] bg-newBgColor border border-newTableBorder text-textColor disabled:opacity-40"
      >
        +
      </button>
    </div>
  );
};

export const SubscriptionPanel: React.FC = () => {
  const t = useT();
  const permissions = usePermissions();
  const canManageBilling =
    !permissions.isResolved || permissions.hasPermission('billing', 'manage');
  const fetch = useFetch();
  const toaster = useToaster();
  const user = useUser();
  const decision = useDecisionModal();
  const openCancellationFeedback = useCancellationFeedbackModal();
  const searchParams = useSearchParams();
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const feedbackDeepLinkHandled = useRef(false);
  const subscriptionRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const subscriptionConfirmationToken = useRef(0);

  const stopSubscriptionConfirmation = useCallback(() => {
    subscriptionConfirmationToken.current += 1;
    if (subscriptionRefreshTimer.current) {
      clearTimeout(subscriptionRefreshTimer.current);
      subscriptionRefreshTimer.current = null;
    }
  }, []);

  useEffect(() => () => stopSubscriptionConfirmation(), [stopSubscriptionConfirmation]);

  const applyOptimisticSubscriptionTier = useCallback(
    async (tier: SubscriptionTier) => {
      await mutate(
        SUBSCRIPTION_KEY,
        (previous: Subscription | undefined) =>
          previous
            ? { ...previous, subscriptionTier: tier, pendingTier: null }
            : previous,
        { revalidate: false }
      );
    },
    [mutate]
  );

  const confirmSubscriptionTier = useCallback(
    (tier: SubscriptionTier, token: number) => {
      const deadline = Date.now() + SUBSCRIPTION_CONFIRMATION_TIMEOUT_MS;

      const attempt = async () => {
        if (token !== subscriptionConfirmationToken.current) return;
        try {
          const res = await fetch('/billing/');
          if (token !== subscriptionConfirmationToken.current) return;
          if (res.ok) {
            const text = await res.text();
            if (token !== subscriptionConfirmationToken.current) return;
            const row = text.trim()
              ? (JSON.parse(text) as Subscription)
              : null;
            if (token !== subscriptionConfirmationToken.current) return;
            if (row?.subscriptionTier === tier) {
              await mutate(SUBSCRIPTION_KEY, row, { revalidate: false });
              if (token !== subscriptionConfirmationToken.current) return;
              void mutate(USAGE_KEY);
              return;
            }
          }
        } catch {
          // A transient read failure keeps the optimistic row and retries.
        }
        if (token !== subscriptionConfirmationToken.current) return;
        // The provider webhook has not landed yet; put the requested plan back
        // instead of letting the pre-webhook read replace it.
        await applyOptimisticSubscriptionTier(tier);
        if (token !== subscriptionConfirmationToken.current) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        subscriptionRefreshTimer.current = setTimeout(() => {
          subscriptionRefreshTimer.current = null;
          void attempt();
        }, Math.min(SUBSCRIPTION_CONFIRMATION_RETRY_MS, remaining));
      };

      subscriptionRefreshTimer.current = setTimeout(() => {
        subscriptionRefreshTimer.current = null;
        void attempt();
      }, Math.min(SUBSCRIPTION_WEBHOOK_SETTLE_MS, Math.max(0, deadline - Date.now())));
    },
    [fetch, mutate, applyOptimisticSubscriptionTier]
  );

  const { data: subscription, isLoading: subLoading, error: subError } = useSubscription();
  const { data: usage, isLoading: usageLoading, error: usageError } = useSubscriptionUsage();
  // Provider capabilities gate the affordances (a store-billed org manages
  // everything in the store; PayPal has no add-ons and no resume).
  const { data: billingConfig, error: billingConfigError } = useBillingConfig();
  const capabilities = billingConfig?.org?.capabilities;
  const managedByStore = billingConfig?.org?.checkoutMode === 'native';
  const manageUrl = billingConfig?.org?.manageUrl ?? null;
  // Manual (admin-granted) and lifetime rows have no vendor subscription, so
  // cancel/resume is meaningless for them (KAN-929).
  const manualOrLifetime = !!subscription && (subscription.isLifetime || subscription.provider === 'manual');
  // Hold provider-specific sections until the config resolves (no flash of
  // Stripe-only affordances for a store-billed org); show everything only if
  // the config endpoint itself fails.
  const configReady = !!billingConfig || !!billingConfigError;
  const can = (flag: keyof NonNullable<typeof capabilities>) =>
    configReady && (capabilities ? capabilities[flag] === true : !!billingConfigError);

  const [selectedTier, setSelectedTier] = useState<SubscriptionTier | null>(null);
  const [changeLoading, setChangeLoading] = useState(false);
  const [cancelLoading, setCancelLoading] = useState(false);
  const [addonLoading, setAddonLoading] = useState<Record<string, boolean>>({});

  const currentTier = (subscription?.subscriptionTier as SubscriptionTier) ?? 'STARTER';
  const period: 'MONTHLY' | 'YEARLY' =
    subscription?.period === 'YEARLY' ? 'YEARLY' : 'MONTHLY';
  const cancelScheduled = isCancelScheduled(subscription);
  const lifecycle = manualOrLifetime
    ? 'active'
    : getSubscriptionLifecycleState(subscription);
  const lapsedState =
    lifecycle === 'payment_failed' || lifecycle === 'ended'
      ? lifecycle
      : null;
  const lapsed = isSubscriptionLapsed(lifecycle);
  // The renewal / period-end date is the pending switch date. `cancelAt` is
  // only the day a cancelled subscription stops, so keep the two separate.
  const renewalDate = formatDate(subscription?.currentPeriodEnd);
  const cancellationDate = formatDate(subscription?.cancelAt);
  const gracePeriodEndDate = formatDate(subscription?.gracePeriodEnd);

  const usageData: UsageData | null = usage?.usage ?? null;
  const limits: UsageLimits | null = usage?.limits ?? null;

  const handleChangePlan = useCallback(async () => {
    if (!selectedTier || selectedTier === currentTier) return;
    stopSubscriptionConfirmation();
    const token = subscriptionConfirmationToken.current;
    setChangeLoading(true);
    try {
      const res = await fetch('/billing/change-plan', {
        method: 'POST',
        body: JSON.stringify({ tier: selectedTier }),
      });
      const body = await res.json();
      if (token !== subscriptionConfirmationToken.current) return;
      if (!res.ok) {
        toaster.show(
          billingErrorMessage(t, body, 'change_plan_failed', 'Failed to change plan'),
          'warning'
        );
        return;
      }
      if (body.url) {
        window.location.href = body.url;
        return;
      }
      if (body.portal) {
        window.location.href = body.portal;
        return;
      }
      if (body.pendingTier) {
        toaster.show(
          t(
            'billing_downgrade_scheduled',
            'Your plan will change at the end of the current billing period'
          )
        );
        setSelectedTier(null);
        refreshSubscriptionData();
        return;
      }
      const requestedTier = selectedTier;
      toaster.show(t('plan_updated', 'Plan updated'), 'success');
      setSelectedTier(null);
      await applyOptimisticSubscriptionTier(requestedTier);
      if (token !== subscriptionConfirmationToken.current) return;
      void updateUserSelfTier(mutate, requestedTier).catch(() => undefined);
      confirmSubscriptionTier(requestedTier, token);
    } catch (err) {
      toaster.show(t('change_plan_failed', 'Failed to change plan'), 'warning');
    } finally {
      if (token === subscriptionConfirmationToken.current) {
        setChangeLoading(false);
      }
    }
  }, [
    fetch,
    selectedTier,
    currentTier,
    toaster,
    t,
    mutate,
    stopSubscriptionConfirmation,
    applyOptimisticSubscriptionTier,
    confirmSubscriptionTier,
  ]);

  const updatePayment = useCallback(async () => {
    try {
      const res = await fetch('/billing/portal');
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.portal) {
        // A 429 already gets the shared localized rate-limit notice.
        if (res.status !== 429) {
          toaster.show(
            billingErrorMessage(
              t,
              body,
              'error_occurred',
              'An error occurred. Please try again.'
            ),
            'warning'
          );
        }
        return;
      }
      window.location.href = body.portal;
    } catch {
      toaster.show(
        t('error_occurred', 'An error occurred. Please try again.'),
        'warning'
      );
    }
  }, [fetch, toaster, t]);

  const handleCancel = useCallback(async () => {
    const resuming = cancelScheduled;
    let feedback = {};
    if (!resuming) {
      const confirmed = await decision.open({
        title: t('cancel_subscription_1', 'Cancel subscription'),
        description: t(
          'billing_cancel_subscription_confirmation',
          'Are you sure you want to cancel your subscription?'
        ),
        approveLabel: t('billing_yes_cancel', 'Yes, cancel'),
      });
      if (!confirmed) return;
      const answer = await openCancellationFeedback('cancel');
      if (answer === null) return;
      feedback = answer;
    }

    setCancelLoading(true);
    try {
      const res = await fetch(resuming ? '/billing/resume' : '/billing/cancel', {
        method: 'POST',
        ...(!resuming ? { body: JSON.stringify(feedback) } : {}),
      });
      const body = await res.json();
      if (!res.ok) {
        toaster.show(
          billingErrorMessage(t, body, 'cancel_failed', 'Failed to update cancellation'),
          'warning'
        );
        return;
      }
      toaster.show(
        resuming
          ? t('subscription_resumed', 'Subscription resumed')
          : t('subscription_canceled', 'Subscription canceled at period end'),
        'success'
      );
      refreshSubscriptionData();
    } catch (err) {
      toaster.show(t('cancel_failed', 'Failed to update cancellation'), 'warning');
    } finally {
      setCancelLoading(false);
    }
  }, [fetch, toaster, t, cancelScheduled, decision, openCancellationFeedback]);

  useEffect(() => {
    if (searchParams.get('cancellationFeedback') !== '1') {
      feedbackDeepLinkHandled.current = false;
      return;
    }
    if (!permissions.isResolved || !canManageBilling) return;
    if (feedbackDeepLinkHandled.current) return;
    feedbackDeepLinkHandled.current = true;

    void (async () => {
      const feedback = await openCancellationFeedback('feedback');
      try {
        if (feedback && (feedback.reason || feedback.feedback)) {
          const res = await fetch('/billing/cancellation-feedback', {
            method: 'POST',
            body: JSON.stringify(feedback),
          });
          if (!res.ok) throw new Error('Feedback failed');
          toaster.show(t('cancellation_feedback_received', 'Thank you for your feedback'), 'success');
        }
      } catch {
        toaster.show(t('cancellation_feedback_failed', 'Failed to save feedback'), 'warning');
      } finally {
        router.replace('/settings/subscription');
      }
    })();
  }, [searchParams, openCancellationFeedback, fetch, toaster, t, router, permissions.isResolved, canManageBilling]);

  const handleUndoPending = useCallback(async () => {
    stopSubscriptionConfirmation();
    setChangeLoading(true);
    try {
      const res = await fetch('/billing/change-plan', {
        method: 'POST',
        body: JSON.stringify({ tier: currentTier }),
      });
      const body = await res.json();
      if (!res.ok) {
        toaster.show(
          billingErrorMessage(t, body, 'undo_pending_failed', 'Failed to undo pending change'),
          'warning'
        );
        return;
      }
      if (body.url) {
        window.location.href = body.url;
        return;
      }
      if (body.portal) {
        window.location.href = body.portal;
        return;
      }
      const [updated] = await refreshSubscriptionData();
      if (updated?.pendingTier) {
        toaster.show(
          t('undo_pending_failed', 'Failed to undo pending change'),
          'warning'
        );
        return;
      }
      void updateUserSelfTier(mutate, currentTier).catch(() => undefined);
      toaster.show(t('pending_change_cleared', 'Pending change cleared'), 'success');
    } catch (err) {
      toaster.show(t('undo_pending_failed', 'Failed to undo pending change'), 'warning');
    } finally {
      setChangeLoading(false);
    }
  }, [fetch, currentTier, toaster, t, mutate, stopSubscriptionConfirmation]);

  const updateAddon = useCallback(
    async (type: AddonType, packs: number) => {
      setAddonLoading((prev) => ({ ...prev, [type]: true }));
      try {
        const res = await fetch('/billing/addons', {
          method: 'POST',
          body: JSON.stringify({ type, packs }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          toaster.show(
            billingErrorMessage(t, body, 'addon_update_failed', 'Failed to update add-on'),
            'warning'
          );
          return;
        }
        toaster.show(t('addon_updated', 'Add-on updated'), 'success');
        refreshSubscriptionData();
      } catch (err) {
        toaster.show(t('addon_update_failed', 'Failed to update add-on'), 'warning');
      } finally {
        setAddonLoading((prev) => ({ ...prev, [type]: false }));
      }
    },
    [fetch, toaster, t]
  );

  const removeAddon = useCallback(
    async (type: AddonType) => {
      setAddonLoading((prev) => ({ ...prev, [type]: true }));
      try {
        const res = await fetch(`/billing/addons/${type}`, {
          method: 'DELETE',
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          toaster.show(
            billingErrorMessage(t, body, 'addon_remove_failed', 'Failed to remove add-on'),
            'warning'
          );
          return;
        }
        toaster.show(t('addon_removed', 'Add-on removed'), 'success');
        refreshSubscriptionData();
      } catch (err) {
        toaster.show(t('addon_remove_failed', 'Failed to remove add-on'), 'warning');
      } finally {
        setAddonLoading((prev) => ({ ...prev, [type]: false }));
      }
    },
    [fetch, toaster, t]
  );

  const isLoading = subLoading || usageLoading;
  const error = subError || usageError;

  if (isLoading) {
    return (
      <div className="bg-newBgColorInner border border-newTableBorder rounded-[4px] p-[24px] animate-pulse h-[200px]" />
    );
  }

  if (!error && !subscription && usage?.billingEnabled !== false) {
    // A workspace that has never subscribed is not an error state. Hold the copy
    // until /billing/config resolves so a store-billed org never flashes "View plans".
    if (!configReady) {
      return (
        <div className="bg-newBgColorInner border border-newTableBorder rounded-[4px] p-[24px] animate-pulse h-[120px]" />
      );
    }
    return (
      <div className="bg-newBgColorInner border border-newTableBorder rounded-[4px] p-[24px] flex flex-col items-center gap-[12px]">
        <span className="text-[14px] text-newTableText">
          {managedByStore
            ? t('billing_subscribe_in_app', 'Plans on this deployment are purchased in the mobile app. Open the app to subscribe.')
            : t('no_subscription_yet', 'This workspace has no subscription yet.')}
        </span>
        {!managedByStore && (
          <Link href="/billing">
            <Button>{t('billing_view_plans', 'View plans')}</Button>
          </Link>
        )}
      </div>
    );
  }

  if (error || !subscription || usage?.billingEnabled === false) {
    return (
      <div className="bg-newBgColorInner border border-newTableBorder rounded-[4px] p-[24px] flex flex-col items-center gap-[12px]">
        <span className="text-[14px] text-red-500">
          {usage?.billingEnabled === false
            ? t('billing_not_enabled', 'Billing is not enabled for this workspace.')
            : t('subscription_load_failed', 'Failed to load subscription')}
        </span>
        <Button onClick={() => refreshSubscriptionData()}>
          {t('try_again', 'Try again')}
        </Button>
      </div>
    );
  }

  const plan = pricing[currentTier];
  const price = period === 'YEARLY' ? plan.year_price : plan.month_price;

  const selectedRank = selectedTier ? tierRank(selectedTier) : -1;
  const currentRank = tierRank(currentTier);

  const canProrate = can('proration');

  const changeActionLabel =
    selectedTier == null || selectedTier === currentTier
      ? t('select_a_plan', 'Select a plan')
      : selectedRank > currentRank
        ? canProrate
          ? t('upgrade_now', 'Upgrade now')
          : t('upgrade', 'Upgrade')
        : t('downgrade_plan', 'Downgrade plan');

  const changeHint =
    selectedTier == null || selectedTier === currentTier
      ? ''
      : selectedRank > currentRank
        ? canProrate
          ? t(
              'upgrade_charge_hint',
              "You'll be charged the prorated difference today."
            )
          : t(
              'upgrade_deferred_hint',
              'Your new plan starts at your next billing date.'
            )
        : t(
            'downgrade_date_hint',
            'Downgrade takes effect {{date}}.',
            { date: renewalDate || t('at_renewal', 'at renewal') }
          );

  return (
    <div className="flex flex-col gap-[24px]">
      {lifecycle === 'grace' && (
        <SubscriptionStatusNotice
          state="grace"
          gracePeriodEndLabel={gracePeriodEndDate}
          action={
            canManageBilling &&
            !manualOrLifetime &&
            !managedByStore &&
            can('portal') ? (
              <Button onClick={updatePayment}>
                {t('billing_update_payment_method', 'Update Payment Method')}
              </Button>
            ) : undefined
          }
        />
      )}
      {lapsedState ? (
        <SubscriptionStatusNotice
          state={lapsedState}
          action={
            canManageBilling && !manualOrLifetime ? (
              <>
                {!managedByStore && can('portal') && (
                  <Button onClick={updatePayment}>
                    {t('billing_update_payment_method', 'Update Payment Method')}
                  </Button>
                )}
                {managedByStore && manageUrl && (
                  <a href={manageUrl} target="_blank" rel="noreferrer">
                    <Button secondary>
                      {t('billing_manage_in_store', 'Manage subscription')}
                    </Button>
                  </a>
                )}
                {!managedByStore &&
                  configReady &&
                  !cancelScheduled &&
                  lifecycle === 'payment_failed' && (
                    <Button
                      loading={cancelLoading}
                      secondary
                      danger
                      onClick={handleCancel}
                    >
                      {t('cancel_subscription_1', 'Cancel subscription')}
                    </Button>
                  )}
              </>
            ) : undefined
          }
        />
      ) : (
      <>
      {/* Current plan */}
      <div className="bg-newBgColorInner border border-newTableBorder rounded-[4px] p-[20px] flex flex-col gap-[16px]">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-[12px]">
          <div className="flex flex-col gap-[4px]">
            <div className="flex items-center gap-[8px]">
              <h3 className="text-[16px] font-semibold text-textColor">
                {t('current_plan', 'Current plan')}
              </h3>
              {user?.isTrailing && (
                <span className="text-[11px] font-medium px-[6px] py-[2px] rounded-full bg-btnPrimary/10 text-btnPrimaryAccent">
                  {t('trial', 'Trial')}
                </span>
              )}
            </div>
            <div className="text-[24px] font-semibold text-textColor">
              {currentTier} · ${price}
              <span className="text-[14px] text-newTableText font-normal">
                {period === 'YEARLY'
                  ? t('billing_slash_year', '/year')
                  : t('billing_slash_month', '/month')}
              </span>
            </div>
            {((cancelScheduled && cancellationDate) ||
              (lifecycle === 'active' && renewalDate)) && (
              <div className="text-[13px] text-newTableText">
                {cancelScheduled
                  ? t('active_until_date', 'Active until {{date}}', { date: cancellationDate })
                  : t('renews_on_date', 'Renews on {{date}}', { date: renewalDate })}
              </div>
            )}
            {subscription?.isLifetime && (
              <div className="text-[13px] text-btnPrimaryAccent">
                {t('lifetime_plan', 'Lifetime plan')}
              </div>
            )}
          </div>
          {manualOrLifetime ? (
            <span className="text-[13px] text-newTableText">
              {t('billing_managed_by_admin', 'Managed by your administrator')}
            </span>
          ) : !canManageBilling ? null : managedByStore ? (
            manageUrl ? (
              <a href={manageUrl} target="_blank" rel="noreferrer">
                <Button secondary>{t('billing_manage_in_store', 'Manage subscription')}</Button>
              </a>
            ) : null
          ) : !configReady ? null : cancelScheduled && !can('periodEndCancel') ? (
            <span className="text-[13px] text-newTableText">
              {t('billing_resubscribe_after_end', 'You can subscribe again once the current period ends.')}
            </span>
          ) : (
            <Button
              loading={cancelLoading}
              secondary={!cancelScheduled}
              danger={!cancelScheduled}
              onClick={handleCancel}
            >
              {cancelScheduled
                ? t('resume_subscription', 'Resume subscription')
                : t('cancel_subscription_1', 'Cancel subscription')}
            </Button>
          )}
        </div>
        {managedByStore && !manualOrLifetime && (
          <div className="text-[13px] text-newTableText">
            {t('billing_managed_by_store', 'Your subscription is managed through the app store on your phone.')}
          </div>
        )}

        {subscription?.pendingTier && (
          <div className="rounded-[4px] bg-amber-500/10 border border-amber-500/20 p-[12px] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-[12px]">
            <span className="text-[13px] text-textColor">
              {cancelScheduled
                ? t(
                    'pending_tier_ends',
                    'Your plan ends on {{date}}.',
                    { date: cancellationDate }
                  )
                : t(
                    'pending_tier_banner',
                    'Switches to {{tier}} on {{date}}.',
                    {
                      tier: subscription.pendingTier,
                      date: renewalDate || t('at_renewal', 'at renewal'),
                    }
                  )}
            </span>
            {canManageBilling && !cancelScheduled && can('planChange') && !managedByStore && (
              <Button
                loading={changeLoading}
                secondary
                onClick={handleUndoPending}
              >
                {t('undo', 'Undo')}
              </Button>
            )}
          </div>
        )}
      </div>
      </>
      )}

      {/* Usage */}
      <div className="bg-newBgColorInner border border-newTableBorder rounded-[4px] p-[20px] flex flex-col gap-[16px]">
        <h3 className="text-[16px] font-semibold text-textColor">
          {t('usage', 'Usage')}
        </h3>
        {usageData && limits ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-[16px]">
            <UsageBar
              label={t('posts', 'Posts')}
              used={usageData.postsThisCycle}
              limit={
                typeof limits.postsPerMonth === 'number'
                  ? limits.postsPerMonth
                  : 0
              }
              unlimited={typeof limits.postsPerMonth !== 'number'}
            />
            <UsageBar
              label={t('video_exports_label', 'Video exports')}
              used={usageData.videoExports}
              limit={limits.videoExports}
            />
            <UsageBar
              label={t('storage_gb_label', 'Storage')}
              used={bytesToGb(usageData.storageBytes)}
              limit={limits.storageGb}
              unit="GB"
            />
            <UsageBar
              label={t('channels', 'Channels')}
              used={usageData.channels}
              limit={typeof limits.channels === 'number' ? limits.channels : 0}
              unlimited={typeof limits.channels !== 'number'}
            />
            <UsageBar
              label={t('team_members', 'Team members')}
              used={usageData.teamMembers}
              limit={typeof limits.teamMembers === 'number' ? limits.teamMembers : 0}
              unlimited={typeof limits.teamMembers !== 'number'}
            />
            <UsageBar
              label={t('competitors', 'Competitors')}
              used={usageData.competitors}
              limit={limits.competitors}
            />
            <UsageBar
              label={t('webhooks', 'Webhooks')}
              used={usageData.webhooks}
              limit={limits.webhooks}
            />
            <UsageBar
              label={t('brand_kits', 'Brand kits')}
              used={usageData.brandKits}
              limit={limits.brandKits}
            />
          </div>
        ) : (
          <div className="text-[13px] text-newTableText">
            {t('usage_unavailable', 'Usage data unavailable')}
          </div>
        )}
      </div>

      {/* Change plan (the store owns plan changes for native providers; PayPal revises through its own approval flow; hidden while a cancellation is scheduled — plans change only after an explicit resume) */}
      {canManageBilling && can('planChange') && !managedByStore && !cancelScheduled && !lapsed && (
      <div className="bg-newBgColorInner border border-newTableBorder rounded-[4px] p-[20px] flex flex-col gap-[16px]">
        <h3 className="text-[16px] font-semibold text-textColor">
          {t('change_plan', 'Change plan')}
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-[12px]">
          {TIER_ORDER.map((tier) => (
            <PlanCard
              key={tier}
              tier={tier}
              plan={pricing[tier]}
              period={period}
              isCurrent={tier === currentTier}
              isSelected={tier === selectedTier}
              onSelect={() => setSelectedTier(tier)}
            />
          ))}
        </div>
        {selectedTier && selectedTier !== currentTier && (
          <div className="flex flex-col sm:flex-row sm:items-center gap-[12px]">
            <Button loading={changeLoading} onClick={handleChangePlan}>
              {changeActionLabel}
            </Button>
            <span className="text-[13px] text-newTableText">{changeHint}</span>
          </div>
        )}
      </div>
      )}
      <BillingContact />

      {/* Add-ons (hidden for lifetime and manual grants — no base vendor subscription to ride on — for providers without them, and while a cancellation is scheduled: the base and its add-ons end at the period end) */}
      {canManageBilling && !subscription?.isLifetime && subscription?.provider !== 'manual' && !cancelScheduled && !lapsed && can('addons') && (
        <div className="bg-newBgColorInner border border-newTableBorder rounded-[4px] p-[20px] flex flex-col gap-[16px]">
          <h3 className="text-[16px] font-semibold text-textColor">
            {t('addons', 'Add-ons')}
          </h3>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-[16px]">
            {(Object.keys(ADDONS) as AddonType[]).map((type) => {
              const copy = ADDON_COPY[type];
              return (
                <AddonControl
                  key={type}
                  title={t(copy.title[0], copy.title[1])}
                  description={t(copy.description[0], copy.description[1], {
                    [copy.amountParam]: ADDON_PACK_SIZES[type],
                    price: formatAddonPrice(ADDON_PRICE_CENTS[type]),
                  })}
                  nudge={
                    type === 'storage' ? (
                      <div className="text-[12px] text-amber-600 mt-[8px]">
                        {t(
                          'storage_addon_nudge',
                          'Storage add-ons are premium on purpose — connect your own storage bucket and get unlimited storage at no extra cost.'
                        )}{' '}
                        <Link
                          href="/settings/storage/providers"
                          className="underline hover:text-textColor"
                        >
                          {t('connect_storage', 'Connect storage')}
                        </Link>
                      </div>
                    ) : undefined
                  }
                  onBuy={(packs) => updateAddon(type, packs)}
                  onRemove={() => removeAddon(type)}
                  loading={addonLoading[type]}
                />
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

const AddonControl: React.FC<{
  title: string;
  description: string;
  nudge?: React.ReactNode;
  onBuy: (packs: number) => void;
  onRemove: () => void;
  loading?: boolean;
}> = ({ title, description, nudge, onBuy, onRemove, loading }) => {
  const t = useT();
  const [packs, setPacks] = useState(1);

  return (
    <div className="border border-newTableBorder rounded-[4px] p-[16px] flex flex-col gap-[12px]">
      <div>
        <div className="text-[14px] font-semibold text-textColor">{title}</div>
        <div className="text-[13px] text-newTableText">{description}</div>
      </div>
      {nudge}
      <div className="flex items-center gap-[12px] pt-[4px]">
        <Stepper value={packs} onChange={setPacks} disabled={loading} />
        <Button loading={loading} onClick={() => onBuy(packs)}>
          {t('buy_update', 'Buy / Update')}
        </Button>
        <Button secondary loading={loading} onClick={onRemove}>
          {t('remove', 'Remove')}
        </Button>
      </div>
    </div>
  );
};
