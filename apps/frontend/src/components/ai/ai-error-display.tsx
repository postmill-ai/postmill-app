'use client';

import React, { FC } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import Link from 'next/link';
import {
  providerErrorAdvice,
  providerErrorFromBody,
  providerErrorHeadline,
} from '@postmill-ai/frontend/components/ai/provider-error';

interface AiErrorDisplayProps {
  error: any;
  onDismiss?: () => void;
}

export const AiErrorDisplay: FC<AiErrorDisplayProps> = ({ error, onDismiss }) => {
  const t = useT();

  if (!error) {
    return null;
  }

  // The org's own provider (OpenAI / Gemini / …) said no — say whose fault it
  // is, what it means, and where to fix it.
  const providerError = providerErrorFromBody(error);
  if (providerError) {
    return (
      <div
        className="flex items-start gap-[12px] bg-yellow-950/20 border border-yellow-700/30 text-yellow-200 rounded-[8px] px-[16px] py-[12px]"
        role="alert"
        data-testid="provider-error"
      >
        <WarningIcon />
        <div className="flex-1 min-w-0 flex flex-col gap-[4px]">
          <p className="text-[14px] leading-[1.5] font-[600] wrap-break-word">
            {providerErrorHeadline(t, providerError)}
          </p>
          <p className="text-[13px] leading-[1.5] wrap-break-word opacity-90">{providerError.message}</p>
          <p className="text-[13px] leading-[1.5] wrap-break-word">
            {providerErrorAdvice(t, providerError)}
            {providerError.settingsUrl && (
              <>
                {' '}
                <Link href={providerError.settingsUrl} className="underline">
                  {t('provider_error_open_settings', 'Open settings')}
                </Link>
              </>
            )}
          </p>
        </div>
        {onDismiss && <DismissButton onDismiss={onDismiss} label={t('dismiss', 'Dismiss')} />}
      </div>
    );
  }

  let errorType: string | undefined;
  let rawMessage: string | undefined;

  if (typeof error === 'string') {
    rawMessage = error;
  } else if (error && typeof error === 'object') {
    errorType = error.error;
    rawMessage = error.message;
  }

  // Each error type resolves through a literal `t()` call so the static i18n
  // audit (tools/codegen/collect-i18n-keys.mjs) can see the keys. A key map
  // indexed by a variable is invisible to the extractor and lets a missing
  // catalog entry ship as a silent English fallback.
  let displayedMessage: string;
  if (errorType === 'BudgetExceeded') {
    displayedMessage = t(
      'ai_budget_exceeded_message',
      "Your organization's AI budget cap has been reached. Adjust it in Settings → AI → LLM Providers."
    );
  } else if (errorType === 'GuardrailViolation') {
    displayedMessage = t(
      'ai_guardrail_violation_message',
      'This request was blocked by a content policy'
    );
  } else if (errorType === 'CapabilityNotAvailable') {
    displayedMessage = t(
      'ai_capability_not_available_message',
      "Image generation isn't available on the current AI provider"
    );
  } else {
    displayedMessage = rawMessage
      ? rawMessage
      : t('ai_error_default', 'An AI error occurred');
  }

  return (
    <div className="flex items-start gap-[12px] bg-yellow-950/20 border border-yellow-700/30 text-yellow-200 rounded-[8px] px-[16px] py-[12px]">
      <WarningIcon />
      <div className="flex-1 min-w-0">
        <p className="text-[14px] leading-[1.5] wrap-break-word">{displayedMessage}</p>
      </div>
      {onDismiss && <DismissButton onDismiss={onDismiss} label={t('dismiss', 'Dismiss')} />}
    </div>
  );
};

const WarningIcon: FC = () => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className="mt-px shrink-0"
  >
    <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
    <line x1="12" y1="9" x2="12" y2="13" />
    <line x1="12" y1="17" x2="12.01" y2="17" />
  </svg>
);

const DismissButton: FC<{ onDismiss: () => void; label: string }> = ({ onDismiss, label }) => (
  <button
    type="button"
    onClick={onDismiss}
    className="shrink-0 text-amber-600 hover:text-amber-700 transition-colors"
    aria-label={label}
  >
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  </button>
);
