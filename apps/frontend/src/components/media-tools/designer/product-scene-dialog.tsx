'use client';

/* eslint-disable @next/next/no-img-element -- generated product scene previews */

import React, { FC, useEffect, useRef, useState } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  PRODUCT_SCENE_STYLES,
  type ProductSceneCandidate,
  type ProductSceneRequest,
  type ProductSceneStyle,
} from './product-scene';

interface ProductSceneDialogProps {
  onPrepare: (request: ProductSceneRequest) => Promise<ProductSceneCandidate>;
  onApply: (candidate: ProductSceneCandidate, variationId: string) => Promise<boolean>;
  onDiscard: (candidate: ProductSceneCandidate) => Promise<void> | void;
  onCancel: () => void;
}

export const ProductSceneDialog: FC<ProductSceneDialogProps> = ({
  onPrepare,
  onApply,
  onDiscard,
  onCancel,
}) => {
  const t = useT();
  const [style, setStyle] = useState<ProductSceneStyle>('minimalist');
  const [prompt, setPrompt] = useState('');
  const [candidate, setCandidate] = useState<ProductSceneCandidate | null>(null);
  const [variationId, setVariationId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const candidateRef = useRef<ProductSceneCandidate | null>(null);
  const discardedRef = useRef<ProductSceneCandidate | null>(null);
  const retainedRef = useRef(false);
  const mountedRef = useRef(true);
  const onDiscardRef = useRef(onDiscard);
  candidateRef.current = candidate;
  onDiscardRef.current = onDiscard;

  const discard = (value: ProductSceneCandidate) => {
    if (retainedRef.current || discardedRef.current === value) return;
    discardedRef.current = value;
    void Promise.resolve(onDiscardRef.current(value)).catch(() => undefined);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const current = candidateRef.current;
      if (current && !retainedRef.current && discardedRef.current !== current) {
        discardedRef.current = current;
        void Promise.resolve(onDiscardRef.current(current)).catch(() => undefined);
      }
    };
  }, []);

  const prepare = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await onPrepare({ style, prompt: prompt.trim() || undefined });
      if (!mountedRef.current) {
        discard(next);
        return;
      }
      setCandidate(next);
      setVariationId(next.variations[0]?.id ?? '');
    } catch (cause) {
      setError((cause as Error)?.message || t('designer_product_scene_failed', 'Product background generation failed'));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!candidate || !variationId || busy) return;
    setBusy(true);
    setError('');
    retainedRef.current = true;
    try {
      const applied = await onApply(candidate, variationId);
      if (!applied) {
        retainedRef.current = false;
        discardedRef.current = candidate;
        setCandidate(null);
        setError(t('designer_product_scene_outdated', 'The design changed before this scene could be applied. Please generate it again.'));
        return;
      }
      retainedRef.current = true;
      onCancel();
    } catch (cause) {
      retainedRef.current = false;
      if (!mountedRef.current) discard(candidate);
      setError((cause as Error)?.message || t('designer_product_scene_failed', 'Product background generation failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-w-[300px] flex-col gap-3">
      {!candidate ? (
        <>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-textColor/60">{t('designer_product_scene_style', 'Advertising style')}</span>
            <select
              aria-label={t('designer_product_scene_style', 'Advertising style')}
              value={style}
              onChange={(event) => setStyle(event.target.value as ProductSceneStyle)}
              className="h-[34px] rounded-md border border-studioBorder bg-newBgColor px-2 text-[12px] text-textColor outline-hidden"
            >
              {PRODUCT_SCENE_STYLES.map((item) => (
                <option key={item} value={item}>
                  {t(`designer_product_scene_style_${item}`, item[0].toUpperCase() + item.slice(1))}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-textColor/60">{t('designer_product_scene_prompt', 'Additional art direction (optional)')}</span>
            <textarea
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={t('designer_product_scene_prompt_placeholder', 'e.g. warm morning light on a stone pedestal')}
              rows={3}
              className="resize-none rounded-md border border-studioBorder bg-newBgColor px-2 py-2 text-[12px] text-textColor outline-hidden"
            />
          </label>
          <p className="text-[11px] leading-relaxed text-textColor/50">
            {t('designer_product_scene_cost_hint', 'Generates three backgrounds from one product extraction. Your product remains a separate editable layer.')}
          </p>
        </>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="text-[12px] font-medium text-textColor/70">
            {t('designer_product_scene_choose', 'Choose a background')}
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {candidate.variations.map((variation, index) => (
              <button
                key={variation.id}
                type="button"
                aria-pressed={variationId === variation.id}
                onClick={() => setVariationId(variation.id)}
                className={`overflow-hidden rounded-md border-2 bg-designerCanvas p-1 transition-colors ${
                  variationId === variation.id ? 'border-designerAccent' : 'border-studioBorder hover:border-designerAccent/60'
                }`}
              >
                <img
                  src={variation.previewUrl}
                  alt={t('designer_product_scene_variation', 'Background variation {{number}}', { number: index + 1 })}
                  className="aspect-square h-full max-h-44 w-full object-contain"
                />
              </button>
            ))}
          </div>
        </div>
      )}
      {error && <div role="alert" className="text-[12px] text-dangerText">{error}</div>}
      <div className="flex justify-end gap-2 pt-1">
        {candidate ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              discard(candidate);
              setCandidate(null);
              setVariationId('');
            }}
            className="rounded-md border border-studioBorder px-3 py-1.5 text-[12px] text-textColor hover:bg-boxHover disabled:opacity-50"
          >
            {t('designer_product_scene_change_settings', 'Change settings')}
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-md border border-studioBorder px-3 py-1.5 text-[12px] text-textColor hover:bg-boxHover disabled:opacity-50"
          >
            {t('cancel', 'Cancel')}
          </button>
        )}
        <button
          type="button"
          disabled={busy || (!!candidate && !variationId)}
          onClick={candidate ? apply : prepare}
          className="rounded-md bg-designerAccent px-4 py-1.5 text-[12px] text-white hover:bg-designerAccent/80 disabled:opacity-50"
        >
          {busy
            ? t('designer_processing_ellipsis', 'Processing...')
            : candidate
              ? t('designer_apply_result', 'Apply result')
              : t('designer_product_scene_generate', 'Generate 3 backgrounds')}
        </button>
      </div>
    </div>
  );
};
