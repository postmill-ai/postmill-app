'use client';

import React from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { ProviderCatalogEntry } from '../use-provider-catalog';

export function ProviderSetupGuide({ entry }: { entry?: ProviderCatalogEntry }) {
  const t = useT();
  if (!entry) return null;

  return (
    <aside
      id="setup-ai-key-guide"
      aria-labelledby="setup-ai-key-guide-title"
      className="bg-newBgColorInner border border-newTableBorder rounded-[12px] p-[20px] flex flex-col gap-[16px] self-start scroll-mt-[16px]"
    >
      <h3 id="setup-ai-key-guide-title" className="text-[16px] font-semibold text-textColor">
        {t('setup_ai_key_guide_title', 'Get a free {{provider}} key', {
          provider: entry.displayName,
        })}
      </h3>
      {!!entry.setupSteps?.length && (
        <ol className="list-decimal ps-[20px] flex flex-col gap-[10px] text-[13px] leading-[1.5] text-textColor">
          {entry.setupSteps.map((step, index) => (
            <li key={index} className="ps-[4px]">
              {t(`setup_ai_${entry.providerId}_step_${index + 1}`, step)}
            </li>
          ))}
        </ol>
      )}
      {entry.keysUrl && (
        <a
          href={entry.keysUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="self-start rounded-[8px] bg-btnPrimary px-[16px] py-[8px] text-[13px] font-medium text-white hover:bg-btnPrimary/90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimary/40"
        >
          {t('setup_ai_get_my_key', 'Get my key')} ↗
        </a>
      )}
      {entry.costNote && (
        <div className="border-t border-newTableBorder pt-[12px] flex flex-col gap-[4px]">
          <h4 className="text-[13px] font-semibold text-textColor">
            {t('setup_ai_cost_title', 'What will it cost?')}
          </h4>
          <p className="text-[12px] leading-[1.5] text-newTableText">
            {t(`provider_cost_note_${entry.providerId}`, entry.costNote)}
          </p>
        </div>
      )}
    </aside>
  );
}
