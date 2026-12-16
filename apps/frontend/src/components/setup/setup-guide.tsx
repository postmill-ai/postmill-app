'use client';

import React, {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  CloseIcon,
  HelpCircleIcon,
} from '@postmill-ai/frontend/components/ui/icons';

export type SetupGuideStep = 'channels' | 'brand' | 'llm' | 'extras';

interface SetupGuideContextValue {
  step: SetupGuideStep;
  setStep: (step: SetupGuideStep) => void;
  isOpen: boolean;
  openGuide: () => void;
  closeGuide: () => void;
}

const SetupGuideContext = createContext<SetupGuideContextValue | null>(null);
const TRIGGER_ID = 'setup-guide-trigger';
const CLOSE_ID = 'setup-guide-close';

export function SetupGuideProvider({ children }: { children: ReactNode }) {
  const [step, setStep] = useState<SetupGuideStep>('channels');
  const [isOpen, setIsOpen] = useState(false);

  const openGuide = useCallback(() => setIsOpen(true), []);
  const closeGuide = useCallback(() => {
    setIsOpen(false);
    document.getElementById(TRIGGER_ID)?.focus();
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    document.getElementById(CLOSE_ID)?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // A modal on top (provider settings, channel config) owns this Escape;
      // closing the guide too would act twice on one key press.
      if (document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      closeGuide();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, closeGuide]);

  const value = useMemo(
    () => ({ step, setStep, isOpen, openGuide, closeGuide }),
    [step, isOpen, openGuide, closeGuide],
  );

  return (
    <SetupGuideContext.Provider value={value}>
      {children}
    </SetupGuideContext.Provider>
  );
}

export function useSetupGuide() {
  const context = useContext(SetupGuideContext);
  if (!context) {
    throw new Error('useSetupGuide must be used inside SetupGuideProvider');
  }
  return context;
}

export function SetupGuideButton() {
  const t = useT();
  const { isOpen, openGuide, closeGuide } = useSetupGuide();
  return (
    <Button
      id={TRIGGER_ID}
      secondary
      onClick={isOpen ? closeGuide : openGuide}
      aria-expanded={isOpen}
      aria-controls={isOpen ? 'setup-guide-panel' : undefined}
      className="h-[36px] px-[12px] text-[13px] shrink-0"
      innerClassName="gap-[7px]"
    >
      <HelpCircleIcon size={18} aria-hidden="true" />
      {t('setup_guide_button', 'Setup guide')}
    </Button>
  );
}

const guideContent = {
  channels: {
    title: ['setup_guide_channels_title', 'Connect your accounts'],
    description: [
      'setup_guide_channels_description',
      'Choose where Postmill should publish your posts; you can add or remove channels later.',
    ],
    steps: [
      ['setup_guide_channels_step_1', 'Choose the social channel you want to connect.'],
      ['setup_guide_channels_step_2', 'Select Connect and authorize Postmill on the channel’s website.'],
      ['setup_guide_channels_step_3', 'Return to Postmill, then continue or skip this optional step.'],
    ],
  },
  brand: {
    title: ['setup_guide_brand_title', 'Your brand'],
    description: [
      'setup_guide_brand_description',
      'Add the basic brand details Postmill can use when helping you create content.',
    ],
    steps: [
      ['setup_guide_brand_step_1', 'Enter the name people know your brand by.'],
      ['setup_guide_brand_step_2', 'Choose a main logo and add the colors you use most.'],
      ['setup_guide_brand_step_3', 'Continue to save your Brand Kit, or skip and do this later in Brand Studio.'],
    ],
  },
  llm: {
    title: ['setup_guide_llm_title', 'Turn on AI'],
    description: [
      'setup_guide_llm_description',
      'Connect an AI provider with your own developer API key so Postmill can help write posts, replies, and media descriptions.',
    ],
    steps: [
      ['setup_guide_llm_step_1', 'Not sure which provider to choose? Start with Google Gemini, which has a free tier.'],
      ['setup_guide_llm_step_2', 'Open the provider’s developer website and create an API key; a chat subscription does not include one.'],
      ['setup_guide_llm_step_3', 'Paste the key into Postmill and save; the first provider is activated for you.'],
      ['setup_guide_llm_step_4', 'Continue once your provider is active, or change it later in Settings.'],
    ],
  },
  extras: {
    title: ['setup_guide_extras_title', 'Extras (optional)'],
    description: [
      'setup_guide_extras_description',
      'Add only the optional tools your workspace needs now; every section can be changed later.',
    ],
    steps: [
      ['setup_guide_extras_step_1', 'Open AI images & video or Content packs to configure those providers.'],
      ['setup_guide_extras_step_2', 'Open Advanced only if you need custom storage, short links, or a VPN.'],
      ['setup_guide_extras_step_3', 'Finish setup when your AI provider is active, or skip extras to leave them all for later.'],
    ],
  },
} as const;

export function SetupGuidePanel() {
  const t = useT();
  const { step, closeGuide } = useSetupGuide();
  const content = guideContent[step];

  return (
    <aside
      id="setup-guide-panel"
      aria-labelledby="setup-guide-title"
      className="w-[340px] shrink-0 min-h-0 overflow-y-auto border-s border-newBorder bg-newBgColorInner mobile:w-full mobile:border-s-0"
    >
      <div className="flex items-start justify-between gap-[12px] px-[20px] pt-[20px]">
        <div>
          <p className="text-[12px] text-newTableText mb-[4px]">
            {t('setup_guide_button', 'Setup guide')}
          </p>
          <h2 id="setup-guide-title" className="text-[20px] font-[600] text-textColor">
            {t(content.title[0], content.title[1])}
          </h2>
        </div>
        <Button
          id={CLOSE_ID}
          secondary
          onClick={closeGuide}
          aria-label={t('setup_guide_close', 'Close setup guide')}
          className="h-[32px] w-[32px] p-0! shrink-0"
        >
          <CloseIcon size={16} aria-hidden="true" />
        </Button>
      </div>

      <div className="px-[20px] py-[16px]">
        <p className="text-[13px] leading-[1.55] text-newTableText">
          {t(content.description[0], content.description[1])}
        </p>
        <ol className="list-decimal ps-[20px] mt-[16px] flex flex-col gap-[12px] text-[13px] leading-[1.55] text-textColor">
          {content.steps.map(([key, fallback]) => (
            <li key={key} className="ps-[4px]">
              {t(key, fallback)}
            </li>
          ))}
        </ol>
      </div>

      {step === 'llm' && (
        <section className="mx-[20px] py-[16px] border-t border-newTableBorder">
          <h3 className="text-[14px] font-[600] text-textColor">
            {t('setup_guide_cost_title', 'What will it cost?')}
          </h3>
          <p className="text-[13px] leading-[1.55] text-newTableText mt-[6px]">
            {t(
              'setup_guide_cost_body',
              'Postmill does not charge for connecting your own key. AI usage is billed by the provider you choose; free-tier limits and any later charges depend on that provider.',
            )}
          </p>
        </section>
      )}

      <section className="mx-[20px] py-[16px] border-t border-newTableBorder">
        <h3 className="text-[14px] font-[600] text-textColor">
          {t('setup_guide_stuck_title', 'Still stuck?')}
        </h3>
        <div className="flex flex-col items-start gap-[10px] mt-[10px] text-[13px]">
          <a
            href="mailto:support@postmill.ai"
            className="text-btnPrimaryAccent hover:underline rounded-[4px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimary/40"
          >
            {t('setup_help_support', 'Contact support')}
          </a>
          <a
            href="https://docs.postmill.ai/user-guide/first-run-setup"
            target="_blank"
            rel="noopener noreferrer"
            className="text-btnPrimaryAccent hover:underline rounded-[4px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimary/40"
          >
            {t('setup_guide_full_guide', 'Read the full guide')}
          </a>
        </div>
      </section>
    </aside>
  );
}
