'use client';
import { storageGet, storageRemove, storageSet } from '@postmill-ai/frontend/lib/safe-storage';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import useSWR, { useSWRConfig } from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { SetupStepper } from '@postmill-ai/frontend/components/setup/setup-stepper';
import { StepImport } from '@postmill-ai/frontend/components/setup/steps/step-import';
import { StepLlm } from '@postmill-ai/frontend/components/setup/steps/step-llm';
import { StepChannels } from '@postmill-ai/frontend/components/setup/steps/step-channels';
import { StepBrand, type SetupBrandHandle } from '@postmill-ai/frontend/components/setup/steps/step-brand';
import { StepExtras } from '@postmill-ai/frontend/components/setup/steps/step-extras';

const STEP_IDS = ['channels', 'brand', 'llm', 'extras'] as const;
type SetupStepId = typeof STEP_IDS[number];

const LEGACY_STEP_IDS: SetupStepId[] = [
  'channels',
  'llm',
  'extras',
  'channels',
  'extras',
  'extras',
  'extras',
  'extras',
];

interface ActiveStepProps {
  onProviderChange?: () => void;
  onActiveChange?: (active: boolean) => void;
  ref?: React.Ref<SetupBrandHandle>;
}

const STEP_COMPONENTS: Record<SetupStepId, React.FC<ActiveStepProps>> = {
  channels: StepChannels,
  brand: StepBrand,
  llm: StepLlm,
  extras: StepExtras,
};

const restoreStepIndex = (): number => {
  if (typeof window === 'undefined') return 0;
  const saved = storageGet('session', 'setup:step');
  if (!saved) return 0;
  if (/^\d+$/.test(saved)) {
    const legacyId = LEGACY_STEP_IDS[Number(saved)];
    return legacyId ? STEP_IDS.indexOf(legacyId) : 0;
  }
  const index = STEP_IDS.indexOf(saved as SetupStepId);
  return index >= 0 ? index : 0;
};

export function SetupWizard() {
  const t = useT();
  const fetch = useFetch();
  const router = useRouter();
  const { mutate: globalMutate } = useSWRConfig();
  const { openModal } = useModals();
  const user = useUser();
  useEffect(() => {
    if (user?.setupCompleted) {
      router.replace('/dashboard');
    }
  }, [user?.setupCompleted, router]);

  // Setup configures org-level providers (owner/admin only). A member who lands here directly
  // can't complete the required LLM step (AI-config endpoints 403) — send them to the app
  // instead of a dead-end wizard. The layout gate already avoids force-redirecting members
  // here; this covers direct navigation / stale links.
  //
  // Gate on `isLoaded`, not `isResolved`: a FAILED /settings/roles/me (e.g. the backend
  // restarting mid-deploy) leaves the role unknown, and waiting for resolution used to
  // strand a member here forever. Ejecting is safe for a privileged user too — the layout
  // gate sends them back to /setup once the permissions fetch recovers and resolves.
  const permissions = usePermissions();
  const canCompleteSetup =
    permissions.isSuperAdmin || permissions.isOwner || permissions.isAdmin;
  useEffect(() => {
    if (permissions.isLoaded && !canCompleteSetup) {
      router.replace('/dashboard');
    }
  }, [permissions.isLoaded, canCompleteSetup, router]);

  const [currentStep, setCurrentStep] = useState<number>(restoreStepIndex);
  const [completedSteps, setCompletedSteps] = useState<Set<number>>(new Set());
  const [skippedSteps, setSkippedSteps] = useState<Set<number>>(new Set());
  const activeStepRef = useRef<SetupBrandHandle | null>(null);
  const [advancing, setAdvancing] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  // Live, uncached active-provider signal reported by StepLlm's own SWR surface — the
  // authoritative gate source (the /dashboard/summary read below is Redis-cached 60s).
  const [llmActive, setLlmActive] = useState(false);

  const steps = useMemo(
    () => [
      { id: 'channels', label: t('setup_step_channels', 'Connect your accounts') },
      { id: 'brand', label: t('setup_step_brand', 'Your brand') },
      { id: 'llm', label: t('setup_step_llm', 'Turn on AI'), required: true },
      { id: 'extras', label: t('setup_step_extras', 'Extras (optional)') },
    ],
    [t]
  );

  // The LLM step's first provider auto-activates synchronously on save (§3.5).
  // Rather than poll (which hammers the throttled /dashboard/summary), we
  // revalidate this once whenever the step reports a provider change — see
  // `handleProviderChange` passed into the active step below.
  const { data: summary, mutate: mutateSummary } = useSWR(
    '/dashboard/summary',
    useCallback(async (url: string) => (await fetch(url)).json(), [fetch]),
    {
      revalidateOnFocus: true,
      revalidateOnReconnect: true,
    }
  );

  const handleProviderChange = useCallback(() => {
    mutateSummary();
  }, [mutateSummary]);

  const currentStepId = STEP_IDS[currentStep];
  useEffect(() => {
    if (typeof window !== 'undefined') {
      storageSet('session', 'setup:step', currentStepId);
    }
  }, [currentStepId]);

  // Prefer the live surface signal; fall back to the (cached) summary so a returning user
  // resuming setup with an already-active provider still clears the gate on first mount.
  const aiProviderActive = llmActive || !!summary?.aiProviderActive;
  const isLastStep = currentStepId === 'extras';
  const canFinish = isLastStep && aiProviderActive;

  const handleNext = useCallback(async () => {
    if ((currentStepId === 'llm' && !aiProviderActive) || advancing) return;
    const beforeContinue = activeStepRef.current?.continue;
    if (beforeContinue) {
      setAdvancing(true);
      try {
        if (!(await beforeContinue())) return;
      } finally {
        setAdvancing(false);
      }
    }
    setCompletedSteps((prev) => new Set(prev).add(currentStep));
    setCurrentStep((step) => Math.min(step + 1, steps.length - 1));
  }, [currentStepId, aiProviderActive, advancing, currentStep, steps.length]);

  const handleSkip = useCallback(() => {
    if (currentStepId === 'llm' || currentStepId === 'extras' || advancing) return;
    setSkippedSteps((prev) => new Set(prev).add(currentStep));
    setCompletedSteps((prev) => new Set(prev).add(currentStep));
    setCurrentStep((step) => Math.min(step + 1, steps.length - 1));
  }, [currentStepId, advancing, currentStep, steps.length]);

  const handleBack = useCallback(() => {
    if (advancing || finishing) return;
    setCurrentStep((step) => Math.max(step - 1, 0));
  }, [advancing, finishing]);

  const handleStepClick = useCallback((index: number) => {
    if (!advancing && !finishing) setCurrentStep(index);
  }, [advancing, finishing]);

  const finishSetup = useCallback(async () => {
    if (!canFinish || finishing) return;
    setFinishing(true);
    setFinishError(null);
    try {
      const res = await fetch('/settings/setup/complete', { method: 'POST' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message || t('setup_complete_failed', 'Could not complete setup. Please try again — if it keeps failing, contact support@postmill.ai.'));
      }
      // CRITICAL: update the /user/self cache BEFORE navigating, otherwise the
      // LayoutComponent gate on /dashboard sees the stale setupCompleted:false
      // and bounces the user back to /setup.
      await globalMutate(
        '/user/self',
        (prev: any) => (prev ? { ...prev, setupCompleted: true } : prev),
        { revalidate: true }
      );
      if (typeof window !== 'undefined') {
        storageRemove('session', 'setup:step');
        storageRemove('session', 'setup:extras:open');
      }
      router.replace('/dashboard');
    } catch (err) {
      setFinishing(false);
      setFinishError(
        err instanceof Error ? err.message : t('setup_complete_failed', 'Could not complete setup. Please try again — if it keeps failing, contact support@postmill.ai.')
      );
    }
  }, [canFinish, finishing, fetch, globalMutate, router, t]);

  const handleSkipExtras = useCallback(() => {
    setSkippedSteps((prev) => new Set(prev).add(currentStep));
    setCompletedSteps((prev) => new Set(prev).add(currentStep));
    void finishSetup();
  }, [currentStep, finishSetup]);

  const openImport = useCallback(() => {
    openModal({
      id: 'setup-import',
      title: t('setup_import_modal_title', 'Import a Postmill workspace'),
      size: 760,
      children: <StepImport />,
    });
  }, [openModal, t]);

  const ActiveStepComponent = STEP_COMPONENTS[currentStepId];
  // Wait for the roles/me resolution: gating on `!isResolved` used to flash the
  // link to members while permissions loaded, then snatch it away. Match
  // StepImport's import policy: the destination organization's actual owners
  // and admins only. Do not use `permissions.isOwner`, which also includes
  // platform super admins without an owner/admin membership.
  const canImport =
    permissions.isResolved &&
    (permissions.role === 'owner' || permissions.role === 'admin');

  return (
    <div className="flex flex-col h-full">
      <div className="shrink-0 px-[24px] pt-[20px] pb-[16px] border-b border-newBorder flex items-start justify-between gap-[20px] mobile:flex-col">
        <div>
          <h1 className="text-[22px] font-[700] text-btnPrimary">
            {t('setup_title', "Welcome! Let's set up your workspace")}
          </h1>
          <p className="text-[13px] text-newTableText mt-[6px] max-w-[720px] leading-[1.5]">
            {t(
              'setup_intro',
              '4 quick steps, about 5 minutes. Skip anything optional and change it later in Settings.'
            )}
          </p>
        </div>
        {canImport && (
          <Button
            onClick={openImport}
            className="bg-transparent! text-btnPrimaryAccent! hover:underline p-0! text-[12px] font-normal shrink-0"
          >
            {t('setup_import_link', 'Moving from another Postmill workspace? Import it')}
          </Button>
        )}
      </div>

      <SetupStepper
        steps={steps}
        currentStep={currentStep}
        completedSteps={completedSteps}
        skippedSteps={skippedSteps}
        onStepClick={handleStepClick}
      />

      <div className="flex-1 min-h-0 overflow-hidden">
        <ActiveStepComponent
          ref={activeStepRef}
          onProviderChange={handleProviderChange}
          onActiveChange={setLlmActive}
        />
      </div>

      {finishError && (
        <div className="shrink-0 px-[24px] py-[8px] bg-dangerText/10 border-t border-dangerText/20 text-dangerText text-[13px]">
          {finishError}
        </div>
      )}

      <div className="shrink-0 h-[64px] px-[24px] border-t border-newBorder flex items-center justify-between bg-primary mobile:h-auto mobile:flex-col mobile:items-stretch mobile:gap-[8px] mobile:py-[8px]">
        <div className="flex items-center gap-[20px] mobile:flex-col mobile:items-stretch mobile:gap-[8px]">
          <Button
            type="button"
            onClick={handleBack}
            disabled={currentStep === 0 || advancing || finishing}
            className="bg-transparent! border border-newTableBorder text-textColor mobile:self-start"
          >
            {t('back', 'Back')}
          </Button>
          <div className="flex items-center gap-[16px] text-[12px] mobile:justify-between mobile:text-[11px]">
            <a
              href="https://docs.postmill.ai/user-guide/first-run-setup"
              target="_blank"
              rel="noopener noreferrer"
              className="text-btnPrimaryAccent hover:underline whitespace-nowrap"
            >
              {t('setup_help_guide', 'Need help? Read the setup guide')} ↗
            </a>
            <a
              href="mailto:support@postmill.ai"
              className="text-btnPrimaryAccent hover:underline whitespace-nowrap"
            >
              {t('setup_help_support', 'Contact support')}
            </a>
          </div>
        </div>

        <div className="flex items-center gap-[12px] mobile:justify-end">
          {currentStepId === 'llm' && (
            <span className="text-[12px] text-newTableText me-[4px]">
              {t('setup_next_extras', 'Next: Extras (optional)')}
            </span>
          )}

          {currentStepId !== 'llm' && !isLastStep && (
            <Button
              type="button"
              onClick={handleSkip}
              disabled={advancing}
              className="bg-transparent! border border-newTableBorder text-textColor!"
            >
              {t('skip', 'Skip')}
            </Button>
          )}

          {isLastStep && (
            <Button
              type="button"
              onClick={handleSkipExtras}
              disabled={!canFinish || finishing}
              className="bg-transparent! border border-newTableBorder text-textColor!"
            >
              {t('setup_skip_extras', 'Skip extras')}
            </Button>
          )}

          {canFinish && (
            <Button
              type="button"
              onClick={finishSetup}
              disabled={finishing}
              className="bg-btnPrimary text-white"
            >
              {finishing
                ? t('finishing', 'Finishing...')
                : t('finish_setup', 'Finish setup')}
            </Button>
          )}

          {!isLastStep && (
            <Button
              type="button"
              onClick={handleNext}
              disabled={(currentStepId === 'llm' && !aiProviderActive) || advancing}
              className="bg-btnPrimary text-white"
            >
              {advancing ? t('setup_continuing', 'Continuing...') : t('continue', 'Continue')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
