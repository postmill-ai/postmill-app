'use client';

import React, { FC, useCallback, useEffect, useMemo, useState } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useSearchParams } from 'next/navigation';
import {
  clearSignupPlan,
  parseSignupPeriod,
  parseSignupPlan,
  readSignupPlan,
} from '@postmill-ai/frontend/app/(app)/auth/signup.plan.component';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { loadStripe, Stripe } from '@stripe/stripe-js';
import { OrganizationSelector } from '@postmill-ai/frontend/components/layout/organization.selector';
import { LanguageComponent } from '@postmill-ai/frontend/components/layout/language.component';
import { AttachToFeedbackIcon } from '@postmill-ai/frontend/components/new-layout/sentry.feedback.component';
import NotificationComponent from '@postmill-ai/frontend/components/notifications/notification.component';
import dynamic from 'next/dynamic';
import { LogoTextComponent } from '@postmill-ai/frontend/components/ui/logo-text.component';
import {
  pricing,
  PlanInterface,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { capitalize } from 'lodash';
import clsx from 'clsx';
import { LoadingComponent } from '@postmill-ai/frontend/components/layout/loading';
import { CheckIconComponent } from '@postmill-ai/frontend/components/ui/check.icon.component';
import { FAQComponent } from '@postmill-ai/frontend/components/billing/faq.component';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { useDubClickId } from '@postmill-ai/frontend/components/layout/dubAnalytics';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import useCookie from 'react-use-cookie';
import { LogoutComponent } from '@postmill-ai/frontend/components/layout/logout.component';
import { DeveloperIconComponent } from '@postmill-ai/frontend/components/developer/developer.icon.component';
import { Button } from '@postmill-ai/react/form/button';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { shouldRetryReadError } from '@postmill-ai/frontend/components/shared/swr-read-retry';

const ModeComponent = dynamic(
  () => import('@postmill-ai/frontend/components/layout/mode.component'),
  {
    ssr: false,
  }
);

const EmbeddedBilling = dynamic(
  () =>
    import('@postmill-ai/frontend/components/billing/embedded.billing').then(
      (mod) => mod.EmbeddedBilling
    ),
  {
    ssr: false,
  }
);

const JoinOver: FC<{ onShowYouTube: () => void }> = ({ onShowYouTube }) => {
  const t = useT();
  const user = useUser();
  return (
    <>
      <div className="text-[46px] font-[600] leading-[110%] tablet:text-[36px] mobile:text-![30px] whitespace-pre-line text-balance">
        {t('billing_join_over', 'Join Over')}{' '}
        <span className="text-[#1d9bf0]">
          {t('billing_entrepreneurs_count', '20,000+ Entrepreneurs')}
        </span>{' '}
        {t('billing_who_use', 'who use')}{' '}
        {t(
          'billing_postmill_grow_social',
          'Postmill To Grow Their Social Presence'
        )}
      </div>

      <div className="flex">
        <button
          type="button"
          onClick={onShowYouTube}
          className="tablet:mb-[32px] mt-[32px] flex gap-[10px] items-center underline hover:font-[700] m-0 p-0 border-0 bg-transparent text-left"
        >
          <div>
            <SafeImage
              className="text-[12px]"
              src="/icons/platforms/youtube.svg"
              width={22.5}
              height={16}
              alt={t('youtube', 'YouTube')}
            />
          </div>
          <div>
            {t(
              'billing_see_the_power_of_postmill',
              'See the power of Postmill (click here)'
            )}
          </div>
        </button>
      </div>

      {!!user?.allowTrial && (
        <div className="flex mt-[32px] mb-[10px] gap-[15px] tablet:mt-[32px] tablet:mb-[32px] text-[16px] font-[500] mobile:flex-col">
          <div className="flex gap-[8px]">
            <div>
              <CheckIconComponent />
            </div>
            <div>{t('billing_no_risk_trial', '100% No-Risk Free Trial')}</div>
          </div>
          <div className="flex-1 flex gap-[8px] justify-center mobile:justify-start">
            <div>
              <CheckIconComponent />
            </div>
            <div>
              {t(
                'billing_pay_nothing_30_days',
                'Pay NOTHING for the first 30 days'
              )}
            </div>
          </div>
          <div className="flex gap-[8px]">
            <div>
              <CheckIconComponent />
            </div>
            <div>
              {t('billing_cancel_anytime', 'Cancel anytime, from settings')}
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export const FirstBillingComponent = () => {
  const { payments } = useVariables();
  const user = useUser();
  const permissions = usePermissions();
  const canManageBilling =
    !permissions.isResolved || permissions.hasPermission('billing', 'manage');
  const canChangePlan = !permissions.isError && canManageBilling;
  const dub = useDubClickId();
  // Stripe.js only loads when Stripe is the deployment's web checkout provider.
  const [stripe] = useState<Promise<Stripe | null> | null>(() =>
    payments.provider === 'stripe' && payments.publicKey ? loadStripe(payments.publicKey) : null
  );
  const searchParams = useSearchParams();
  // Preselect plan/period: URL params win (direct deep-link to the paywall),
  // then the localStorage handoff written by SignupPlanComponent on /auth.
  // Read once in the initializers (idempotent under StrictMode) and cleared
  // in the effect below; defaults are PRO / MONTHLY.
  const [stored] = useState(readSignupPlan);
  const [tier, setTier] = useState<PlanInterface['current']>(
    () =>
      parseSignupPlan(searchParams.get('plan')) ??
      parseSignupPlan(stored.plan) ??
      'PRO'
  );
  const [period, setPeriod] = useState(
    () =>
      parseSignupPeriod(searchParams.get('period')) ??
      parseSignupPeriod(stored.period) ??
      'MONTHLY'
  );

  useEffect(() => {
    clearSignupPlan();
  }, []);
  const fetch = useFetch();
  const modals = useModals();
  const t = useT();
  const toaster = useToaster();
  const [datafast_visitor_id] = useCookie('datafast_visitor_id', '');
  const [datafast_session_id] = useCookie('datafast_session_id', '');
  const [redirecting, setRedirecting] = useState(false);

  const loadCheckout = useCallback(async () => {
    const res = await fetch('/billing/embedded', {
      method: 'POST',
      body: JSON.stringify({
        billing: tier,
        period: period,
        ...(datafast_visitor_id && datafast_session_id
          ? { datafast_visitor_id, datafast_session_id }
          : {}),
        ...(dub ? { dub } : {}),
      }),
    });
    if (!res.ok) {
      // Tag the status so the hook's shouldRetryOnError can skip final 4xx
      // refusals while keeping 5xx, 408, 429 and network failures retryable.
      throw Object.assign(
        new Error(`Checkout request failed with status ${res.status}`),
        { status: res.status }
      );
    }
    const body = await res.json();
    if (payments.checkoutMode === 'embedded' && !body?.client_secret) {
      // A 200 response without a client secret cannot succeed on retry.
      throw Object.assign(
        new Error('Checkout response is missing a client secret'),
        { status: res.status }
      );
    }
    return body;
  }, [
    fetch,
    tier,
    period,
    datafast_visitor_id,
    datafast_session_id,
    dub,
    payments.checkoutMode,
  ]);

  // Hosted providers (PayPal, a regional PSP) hand back a vendor page to redirect to
  // instead of an embeddable form; the return URL lands on /posts?check=<id>.
  const startHostedCheckout = useCallback(async () => {
    setRedirecting(true);
    try {
      const result = await loadCheckout();
      const url = result?.url || result?.portal;
      if (!url) {
        throw new Error('no redirect');
      }
      window.location.href = url;
    } catch {
      setRedirecting(false);
      toaster.show(
        t('billing_checkout_failed', 'We could not start the checkout. Please try again.'),
        'warning'
      );
    }
  }, [loadCheckout, toaster, t]);

  const showYouTube = () => {
    modals.openModal({
      title: t(
        'billing_grow_fast_with_postmill_play_video',
        'Grow Fast With Postmill (Play the video)'
      ),
      children: (
        <iframe
          className="h-full aspect-video min-w-[800px]"
          src="https://www.youtube.com/embed/BdsCVvEYgHU?si=vvhaZJ8I5oXXvVJS?autoplay=1"
          title={t('billing_postmill_tutorial', 'Postmill Tutorial')}
          allow="autoplay"
          allowFullScreen
        />
      ),
    });
  };

  const isEmbedded = payments.checkoutMode === 'embedded' && !!stripe;
  // Only the embedded flow pre-creates a checkout session on plan change; a
  // hosted provider creates its session when the user clicks through.
  const { data, error, isLoading, isValidating, mutate } = useSWR(
    isEmbedded && permissions.isResolved && canManageBilling ? `/billing-${tier}-${period}` : null,
    loadCheckout,
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
      refreshWhenOffline: false,
      refreshWhenHidden: false,
      shouldRetryOnError: shouldRetryReadError,
    }
  );

  const price = useMemo(() => Object.entries(pricing), []);

  return (
    <div className="blurMe flex flex-1 flex-col bg-newBgColorInner pb-[60px] mobile:pb-[100px]">
      <div className="h-[92px] px-[80px] tablet:px-[32px] mobile:px-![16px] py-[20px] flex border-b border-newColColor">
        <div className="flex-1 flex items-center text-textColor">
          <LogoTextComponent />
        </div>
        <div className="flex items-center">
          <div className="flex gap-[20px] text-textItemBlur">
            <OrganizationSelector />
            <div className="hover:text-newTextColor">
              <ModeComponent />
            </div>
            <div className="w-px h-[20px] bg-blockSeparator" />
            <LanguageComponent />
            <div className="w-px h-[20px] bg-blockSeparator" />
            <AttachToFeedbackIcon />
            <DeveloperIconComponent />
            <NotificationComponent />
            <div className="hover:text-newTextColor">
              <LogoutComponent isIcon={true} />
            </div>
          </div>
        </div>
      </div>
      <div className="flex px-[80px] tablet:px-[32px] mobile:px-![16px] flex-1 flex-row tablet:flex-none tablet:flex-col-reverse">
        <div className="flex-1 py-[40px] tablet:pt-[80px] flex flex-col pe-[40px] tablet:pe-0">
          <div className="block tablet:hidden">
            <JoinOver onShowYouTube={showYouTube} />
          </div>
          {permissions.isError ? (
            <div className="flex flex-col gap-[16px] rounded-[12px] border border-newColColor p-[24px]">
              <div className="text-[18px] font-[600]">
                {t(
                  'permissions_load_failed_title',
                  "We couldn't verify your access"
                )}
              </div>
              <div className="text-[14px] text-textItemBlur">
                {t(
                  'permissions_load_failed_description',
                  'Your permissions could not be loaded. Check your connection and try again.'
                )}
              </div>
              <div>
                <Button onClick={permissions.refresh}>
                  {t('retry', 'Retry')}
                </Button>
              </div>
            </div>
          ) : permissions.isResolved && !canManageBilling ? (
            <div className="flex flex-col gap-[16px] rounded-[12px] border border-newColColor p-[24px]">
              <div className="text-[18px] font-[600]">
                {t(
                  'billing_manager_required_title',
                  'Only an owner or billing manager can subscribe'
                )}
              </div>
              <div className="text-[14px] text-textItemBlur">
                {t(
                  'billing_manager_required_description',
                  'Ask an owner or billing manager in this workspace to change the plan.'
                )}
              </div>
            </div>
          ) : isEmbedded ? (
            error ? (
              <div className="flex flex-col gap-[16px] rounded-[12px] border border-newColColor p-[24px]">
                <div className="text-[18px] font-[600]">
                  {t(
                    'billing_checkout_failed',
                    'We could not start the checkout. Please try again.'
                  )}
                </div>
                <div>
                  <Button
                    onClick={() => {
                      void mutate().catch(() => undefined);
                    }}
                    loading={isValidating}
                  >
                    {t('retry', 'Retry')}
                  </Button>
                </div>
              </div>
            ) : !isLoading && data?.client_secret ? (
              <EmbeddedBilling
                stripe={stripe!}
                secret={data.client_secret}
                showCoupon={period === 'MONTHLY'}
                autoApplyCoupon={data.auto_apply_coupon}
              />
            ) : (
              <LoadingComponent />
            )
          ) : payments.checkoutMode === 'embedded' ? (
            // Embedded provider configured but Stripe.js could not load (no
            // publishable key at build time) — say so instead of pretending the
            // deployment is app-store only.
            <div className="rounded-[12px] border border-newColColor p-[24px] text-[14px] text-textItemBlur">
              {t(
                'billing_checkout_unavailable',
                'Checkout is temporarily unavailable. Please try again later.'
              )}
            </div>
          ) : payments.checkoutMode === 'hosted' ? (
            <div className="flex flex-col gap-[16px] rounded-[12px] border border-newColColor p-[24px]">
              <div className="text-[18px] font-[600]">
                {t('billing_hosted_title', 'Complete your subscription')}
              </div>
              <div className="text-[14px] text-textItemBlur">
                {t(
                  'billing_hosted_description',
                  'You will be taken to {{provider}} to approve the subscription and then brought back here.',
                  { provider: payments.displayName }
                )}
              </div>
              <Button onClick={startHostedCheckout} loading={redirecting}>
                {t('billing_continue_with_provider', 'Continue with {{provider}}', {
                  provider: payments.displayName,
                })}
              </Button>
            </div>
          ) : (
            <div className="rounded-[12px] border border-newColColor p-[24px] text-[14px] text-textItemBlur">
              {t(
                'billing_native_only',
                'Subscriptions for this deployment are managed through the mobile app store.'
              )}
            </div>
          )}
        </div>
        <div className="flex flex-col ps-[40px] tablet:ps-![0] border-l border-newColColor py-[40px] mobile:pt-![24px] tablet:border-none tablet:pb-0">
          <div className="top-[20px] sticky">
            <div className="hidden tablet:block">
              <JoinOver onShowYouTube={showYouTube} />
            </div>
            <div className="flex mb-[24px] mobile:flex-col">
              <div className="flex-1 text-[24px] font-[700]">
                {t('billing_choose_plan', 'Choose a Plan')}
              </div>
              <div className="h-[44px] px-[6px] mobile:px-0 flex items-center justify-center mobile:justify-start gap-[12px] border border-newColColor rounded-[12px] select-none">
                <button
                  type="button"
                  disabled={!canChangePlan}
                  className={clsx(
                    'm-0 p-0 border-0 h-[32px] mobile:flex-1 rounded-[6px] text-[16px] px-[12px] flex justify-center items-center',
                    period === 'MONTHLY'
                      ? 'bg-boxFocused text-textItemFocused'
                      : 'bg-transparent',
                    canChangePlan ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'
                  )}
                  onClick={() => setPeriod('MONTHLY')}
                >
                  {t('billing_monthly', 'Monthly')}
                </button>
                <button
                  type="button"
                  disabled={!canChangePlan}
                  className={clsx(
                    'm-0 p-0 border-0 gap-[10px] h-[32px] mobile:flex-1 rounded-[6px] text-[16px] px-[12px] flex justify-center items-center',
                    period === 'YEARLY'
                      ? 'bg-boxFocused text-textItemFocused'
                      : 'bg-transparent',
                    canChangePlan ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'
                  )}
                  onClick={() => setPeriod('YEARLY')}
                >
                  <div>{t('billing_yearly', 'Yearly')}</div>
                  <div className="bg-[#AA0FA4] text-[white] px-[8px] rounded-[4px] mobile:hidden">
                    {t('billing_20_percent_off', '20% Off')}
                  </div>
                </button>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-[8px] mobile:grid-cols-2! tablet:grid-cols-4">
              {price.map(
                ([key, value]) => (
                  <button
                    type="button"
                    disabled={!canChangePlan}
                    onClick={() => setTier(key as PlanInterface['current'])}
                    key={key}
                    className={clsx(
                      'm-0 p-0 border-0 bg-transparent text-left select-none w-[266px] h-[138px] tablet:w-full tablet:h-[124px] p-[24px] tablet:p-[15px] rounded-[20px] flex flex-col',
                      canChangePlan ? 'cursor-pointer' : 'cursor-not-allowed opacity-60',
                      key === tier
                        ? 'border-[1.5px] border-[#618DFF]'
                        : 'border-[1.5px] border-newColColor'
                    )}
                  >
                    <div className="text-[20px] mobile:text-[18px] font-[500]">
                      {capitalize(key)}
                    </div>
                    <div className="text-[24px] mobile:text-[18px] font-[400]">
                      <span className="text-[44px] mobile:text-[30px] font-[600]">
                        $
                        {
                          value[
                            period === 'MONTHLY' ? 'month_price' : 'year_price'
                          ]
                        }
                      </span>{' '}
                      {period === 'MONTHLY'
                        ? t('billing_per_month', '/ month')
                        : t('billing_per_year', '/ year')}
                    </div>
                  </button>
                ),
                []
              )}
            </div>
            <div className="flex flex-col mt-[54px] gap-[24px] tablet:mt-[40px]">
              <div className="text-[24px] font-[700]">
                {t('billing_features', 'Features')}
              </div>
              <BillingFeatures tier={tier} />
            </div>
            <div className="flex flex-col mobile:hidden tablet:hidden">
              {/*<div>asd</div>*/}
              <FAQComponent />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

type FeatureItem = {
  key: string;
  defaultValue: string;
  prefix?: string | number;
  badge?: 'yes' | 'no' | 'unlimited';
};

export const BillingFeatures: FC<{ tier: PlanInterface['current'] }> = ({
  tier,
}) => {
  const t = useT();
  const currentPricing = pricing[tier];

  const features = useMemo((): FeatureItem[] => {
    const list: FeatureItem[] = [];

    list.push({
      key: 'billing_unlimited_ai_creation',
      defaultValue: 'Unlimited AI creation',
    });

    list.push({
      key:
        currentPricing.channel === 1
          ? 'billing_social_channel'
          : 'billing_social_channels',
      defaultValue:
        currentPricing.channel === 1 ? 'social channel' : 'social channels',
      prefix:
        currentPricing.channel >= 10000
          ? 'unlimited'
          : currentPricing.channel,
    });

    list.push({
      key: 'billing_posts_per_month',
      defaultValue: 'posts per month',
      prefix:
        currentPricing.posts_per_month >= 10000
          ? 'unlimited'
          : currentPricing.posts_per_month,
    });

    list.push({
      key:
        currentPricing.team_members === 1
          ? 'billing_team_member'
          : 'billing_team_members',
      defaultValue:
        currentPricing.team_members === 1 ? 'team member' : 'team members',
      prefix: currentPricing.team_members,
    });

    list.push({
      key:
        currentPricing.brand_kits === 1
          ? 'billing_brand_kit'
          : 'billing_brand_kits',
      defaultValue:
        currentPricing.brand_kits === 1 ? 'brand kit' : 'brand kits',
      prefix: currentPricing.brand_kits,
    });

    list.push({
      key: 'billing_campaigns',
      defaultValue: 'Campaigns',
      badge: currentPricing.campaigns ? 'yes' : 'no',
    });

    list.push({
      key: 'billing_api_and_mcp',
      defaultValue: 'API & MCP',
      badge: currentPricing.api && currentPricing.mcp ? 'yes' : 'no',
    });

    list.push({
      key:
        currentPricing.webhooks === 1
          ? 'billing_webhook'
          : 'billing_webhooks',
      defaultValue: currentPricing.webhooks === 1 ? 'webhook' : 'webhooks',
      prefix: currentPricing.webhooks,
    });

    list.push({
      key:
        currentPricing.competitors === 1
          ? 'billing_competitor'
          : 'billing_competitors',
      defaultValue:
        currentPricing.competitors === 1 ? 'competitor' : 'competitors',
      prefix: currentPricing.competitors,
    });

    list.push({
      key: 'billing_analytics_retention',
      defaultValue: 'analytics retention',
      prefix: `${currentPricing.analytics_retention_days} days`,
    });

    list.push({
      key: 'billing_video_exports_per_month',
      defaultValue: 'video exports/mo',
      prefix: currentPricing.video_exports,
    });

    list.push({
      key: 'billing_hosted_storage',
      defaultValue: 'hosted storage',
      prefix: `${currentPricing.storage_gb} GB`,
    });

    list.push({
      key: 'billing_byo_storage',
      defaultValue: 'BYO storage',
      badge: currentPricing.byo_storage ? 'yes' : 'no',
    });

    list.push({
      key: 'billing_priority_support',
      defaultValue: 'Priority support',
      badge: currentPricing.priority ? 'yes' : 'no',
    });

    return list;
  }, [currentPricing, t]);

  const renderFeature = (feature: FeatureItem) => {
    const translatedText = t(feature.key, feature.defaultValue);
    if (feature.badge === 'unlimited' || feature.prefix === 'unlimited') {
      return t('billing_unlimited_feature', 'Unlimited {{feature}}', {
        feature: translatedText,
      });
    }
    if (feature.prefix !== undefined) {
      return t('billing_feature_with_prefix', '{{prefix}} {{feature}}', {
        prefix: feature.prefix,
        feature: translatedText,
      });
    }
    return translatedText;
  };

  return (
    <div className="grid grid-cols-2 mobile:grid-cols-1 gap-y-[8px] gap-x-[32px]">
      {features.map((feature) => (
        <div key={feature.key} className="flex items-center gap-[8px]">
          <div>
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="17"
              height="17"
              viewBox="0 0 17 17"
              fill="none"
            >
              <path
                d="M11.825 0H4.84167C1.80833 0 0 1.80833 0 4.84167V11.8167C0 14.8583 1.80833 16.6667 4.84167 16.6667H11.8167C14.85 16.6667 16.6583 14.8583 16.6583 11.825V4.84167C16.6667 1.80833 14.8583 0 11.825 0ZM12.3167 6.41667L7.59167 11.1417C7.475 11.2583 7.31667 11.325 7.15 11.325C6.98333 11.325 6.825 11.2583 6.70833 11.1417L4.35 8.78333C4.10833 8.54167 4.10833 8.14167 4.35 7.9C4.59167 7.65833 4.99167 7.65833 5.23333 7.9L7.15 9.81667L11.4333 5.53333C11.675 5.29167 12.075 5.29167 12.3167 5.53333C12.5583 5.775 12.5583 6.16667 12.3167 6.41667Z"
                fill="currentColor"
              />
            </svg>
          </div>
          <div className="flex items-center gap-[8px]">
            {feature.badge && feature.badge !== 'unlimited' && (
              <span
                className={clsx(
                  'inline-flex items-center px-[6px] py-px rounded-[4px] text-[11px] font-[500]',
                  feature.badge === 'no'
                    ? 'bg-red-500/20 text-dangerText'
                    : 'bg-green-500/20 text-(--positive,#32d583)'
                )}
              >
                {feature.badge === 'yes'
                  ? t('billing_yes_badge', 'Yes')
                  : t('billing_no_badge', 'No')}
              </span>
            )}
            <span>{renderFeature(feature)}</span>
          </div>
        </div>
      ))}
    </div>
  );
};
