'use client';

import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { StepFrame } from '@postmill-ai/frontend/components/setup/step-frame';
import { ProviderSettingsPanel } from '@postmill-ai/frontend/components/settings/shared/kit/provider-settings-panel';
import { aiDescriptor } from '@postmill-ai/frontend/components/settings/shared/kit/descriptors/ai.descriptor';
import { useProviderSurface } from '@postmill-ai/frontend/components/settings/shared/kit/use-provider-surface';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export function StepLlm({
  onProviderChange,
  onActiveChange,
}: {
  onProviderChange?: () => void;
  onActiveChange?: (active: boolean) => void;
}) {
  const t = useT();

  // Shares the SWR cache ('org-ai-config') with the panel below, so this sees the
  // provider the instant it is saved. The setup gate ("Next") requires an ACTIVE
  // provider, but the backend only auto-activates the org's very first row and swallows
  // any failure (isFirstProvider + best-effort setActive in OrgAiSettingsService.upsert).
  // When that heuristic misses, the provider is saved-but-inactive and Next stays disabled
  // with no obvious remedy. Deterministically activate a configured provider here so that
  // adding one always flips the gate — mirrors the panel's manual "Make Primary" condition.
  const surface = useProviderSurface(aiDescriptor);
  const { data, setPrimary, mutate } = surface;

  const rows = data?.rows ?? [];
  const hasActive = rows.some((r) => r.isConfigured && r.isPrimary);
  const target = useMemo(
    () => rows.find((r) => r.isConfigured && r.enabled && !r.isPrimary),
    [rows]
  );
  const targetId = hasActive ? undefined : target?.identifier;
  const targetVersion = target?.version;

  // One activation attempt per provider — if set-active rejects we don't hot-retry
  // (the panel's manual "Make Primary" remains as a fallback).
  const attemptedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!targetId || attemptedRef.current === targetId) return;
    attemptedRef.current = targetId;
    setPrimary(targetId, targetVersion).then(() => {
      mutate();
      onProviderChange?.();
    });
  }, [targetId, targetVersion, setPrimary, mutate, onProviderChange]);

  // Drive the wizard's "Next"/"Finish" gate from this uncached, authoritative surface
  // rather than the Redis-cached (60s) /dashboard/summary — otherwise the gate reflects
  // a stale `aiProviderActive:false` for up to a minute after the provider goes active.
  useEffect(() => {
    onActiveChange?.(hasActive);
  }, [hasActive, onActiveChange]);

  const handleChange = useCallback(() => {
    mutate();
    onProviderChange?.();
  }, [mutate, onProviderChange]);

  return (
    <StepFrame
      title={t('setup_llm_title', 'Turn on AI')}
      titleAccessory={
        <a
          href="#setup-ai-key-guide"
          className="text-[13px] text-btnPrimaryAccent hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimary/40 rounded-[4px]"
        >
          {t('setup_ai_key_help_link', 'How do I get a key? (2 min)')}
        </a>
      }
      subtitle={t(
        'setup_llm_subtitle',
        'Postmill uses AI to help you write posts, replies and media descriptions. To turn it on you need an API key — think of it as a password that lets Postmill use the AI provider on your behalf; you get it from the provider\'s website and we store it encrypted. This step is required, but you can change or remove the provider anytime in Settings.'
      )}
    >
      <ProviderSettingsPanel
        descriptor={aiDescriptor}
        hideHeader
        presentation="setup"
        recommendedProviderId="google"
        onChange={handleChange}
      >
        <div
          role="note"
          className="rounded-[8px] border border-amber-500/30 bg-amber-500/10 px-[12px] py-[10px] text-[13px] leading-[1.5] text-amber-800 dark:text-amber-400"
        >
          {t(
            'setup_ai_chat_subscription_warning',
            "Heads up: a ChatGPT Plus or Claude Pro chat subscription doesn't include an API key. Keys come from the AI company's developer site and are billed separately there."
          )}
        </div>
      </ProviderSettingsPanel>
    </StepFrame>
  );
}
