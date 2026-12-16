'use client';

import React, { FC, useState } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { AI_SETUP_HREF } from '@postmill-ai/frontend/components/layout/use-ai-active';
import {
  AI_BUDGET_EXCEEDED_FALLBACK,
  AI_BUDGET_EXCEEDED_KEY,
  isBudgetExceededResponse,
} from '@postmill-ai/frontend/components/media-tools/budget-error';
import { VoicePicker } from './voice-picker';
import { HeyGenVoice } from './use-heygen';

interface VoiceoverProps {
  voices: HeyGenVoice[];
  onGenerated: () => void;
}

export const Voiceover: FC<VoiceoverProps> = ({ voices, onGenerated }) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const modal = useModals();

  const [voice, setVoice] = useState<{ voiceId: string; name: string } | null>(null);
  const [text, setText] = useState('');
  const [generating, setGenerating] = useState(false);

  const valid = voice && text.trim();

  const generate = async () => {
    if (!valid) return;
    setGenerating(true);
    try {
      const res = await fetch('/media/heygen/tts', {
        method: 'POST',
        body: JSON.stringify({ voiceId: voice!.voiceId, text }),
      });
      if (!res.ok) {
        if (await isBudgetExceededResponse(res)) {
          toaster.show(
            t(AI_BUDGET_EXCEEDED_KEY, AI_BUDGET_EXCEEDED_FALLBACK),
            'warning',
            AI_SETUP_HREF,
            t('provider_error_open_settings', 'Open settings')
          );
          return;
        }
        toaster.show(t('heygen_failed_to_start_voiceover', 'Failed to start the voiceover'), 'warning');
        return;
      }
      toaster.show(t('heygen_voiceover_started_track_queue', 'Voiceover started — track it in the queue'), 'success');
      onGenerated();
    } catch {
      toaster.show(t('heygen_failed_to_start_voiceover', 'Failed to start the voiceover'), 'warning');
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div className="flex flex-col gap-[16px] max-w-[560px]">
      <p className="text-[13px] text-newTextColor/60">
        {t('heygen_voiceover_intro', 'Generate a voiceover track from text using any HeyGen voice. It saves to your Files audio folder.')}
      </p>

      <button
        type="button"
        onClick={() =>
          modal.openModal({
            classNames: { modal: 'text-textColor' },
            children: <VoicePicker voices={voices} selectedId={voice?.voiceId} onSelect={(v) => setVoice({ voiceId: v.voiceId, name: v.name })} />,
          })
        }
        className="flex items-center justify-between gap-[8px] px-[12px] py-[10px] rounded-[10px] border border-studioBorder hover:border-[#2B5CD3] transition-all text-left"
      >
        <div>
          <div className="text-[13px] text-textColor">{voice?.name || t('heygen_pick_a_voice', 'Pick a voice')}</div>
          <div className="text-[11px] text-newTextColor/60">{t('heygen_voice_label', 'Voice')}</div>
        </div>
        <span className="text-newTextColor/60">🎙️</span>
      </button>

      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={t('heygen_type_script_to_read_aloud', 'Type the script to read aloud…')}
        rows={7}
        className="w-full px-[12px] py-[10px] rounded-[10px] bg-newBgColorInner border border-studioBorder text-[13px] text-textColor outline-hidden focus:border-[#2B5CD3] resize-none"
      />

      <button
        type="button"
        onClick={generate}
        disabled={!valid || generating}
        className="px-[20px] h-[42px] rounded-[10px] bg-[#2B5CD3] text-white text-[14px] font-[600] hover:bg-[#2B5CD3]/80 disabled:opacity-40 disabled:cursor-not-allowed transition-all w-fit"
      >
        {generating ? t('heygen_starting', 'Starting…') : t('heygen_generate_voiceover_to_files', 'Generate voiceover → Files')}
      </button>
    </div>
  );
};
