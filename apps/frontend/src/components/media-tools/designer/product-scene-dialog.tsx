'use client';

/* eslint-disable @next/next/no-img-element -- generated product scene previews */

import React, { FC, useEffect, useRef, useState } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  PRODUCT_SCENE_STYLES,
  MAX_PRODUCT_SCENE_FORMATS_PER_RUN,
  type ProductSceneCandidate,
  type ProductSceneFormat,
  type ProductSceneRequest,
  type ProductSceneStyle,
} from './product-scene';

interface ProductSceneDialogProps {
  formats?: ProductSceneFormat[];
  activeOutputId?: string;
  onPrepare: (request: ProductSceneRequest) => Promise<ProductSceneCandidate>;
  onApply: (candidate: ProductSceneCandidate, variationIds: Record<string, string>) => Promise<boolean>;
  onDiscard: (candidate: ProductSceneCandidate) => Promise<void> | void;
  onCancel: () => void;
}

export const ProductSceneDialog: FC<ProductSceneDialogProps> = ({
  formats,
  activeOutputId,
  onPrepare,
  onApply,
  onDiscard,
  onCancel,
}) => {
  const t = useT();
  const [style, setStyle] = useState<ProductSceneStyle>('minimalist');
  const [prompt, setPrompt] = useState('');
  const [selectedFormats, setSelectedFormats] = useState<Set<string>>(
    () => new Set(activeOutputId ? [activeOutputId] : [])
  );
  const [candidate, setCandidate] = useState<ProductSceneCandidate | null>(null);
  const [variationIds, setVariationIds] = useState<Record<string, string>>({});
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
    if (busy || (formats && !selectedFormats.size)) return;
    setBusy(true);
    setError('');
    try {
      const next = await onPrepare({
        style,
        prompt: prompt.trim() || undefined,
        ...(formats ? { targetOutputIds: Array.from(selectedFormats) } : {}),
      });
      if (!mountedRef.current) {
        discard(next);
        return;
      }
      setCandidate(next);
      setVariationIds(Object.fromEntries(next.targets.map((target) => [
        target.outputId,
        target.variations[0]?.id ?? '',
      ])));
    } catch (cause) {
      setError((cause as Error)?.message || t('designer_product_scene_failed', 'Product background generation failed'));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!candidate || busy || candidate.targets.some((target) => !variationIds[target.outputId])) return;
    setBusy(true);
    setError('');
    retainedRef.current = true;
    try {
      const applied = await onApply(candidate, variationIds);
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

  const generationCount = (formats ? selectedFormats.size : 1) * 3;
  const formatCapReached = selectedFormats.size >= MAX_PRODUCT_SCENE_FORMATS_PER_RUN;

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
          {formats && formats.length > 1 && (
            <fieldset className="rounded-md border border-studioBorder p-2">
              <legend className="px-1 text-[10px] text-textColor/60">
                {t('designer_product_scene_formats', 'Generate for formats')}
              </legend>
              <div className="max-h-32 space-y-1 overflow-y-auto">
                {formats.map((format) => (
                  <label key={format.id} className="flex items-center gap-2 px-1 py-1 text-[11px] text-textColor">
                    <input
                      type="checkbox"
                      checked={selectedFormats.has(format.id)}
                      disabled={format.id === activeOutputId || (formatCapReached && !selectedFormats.has(format.id))}
                      onChange={() => setSelectedFormats((current) => {
                        const next = new Set(current);
                        if (next.has(format.id)) next.delete(format.id);
                        else if (next.size < MAX_PRODUCT_SCENE_FORMATS_PER_RUN) next.add(format.id);
                        return next;
                      })}
                      className="h-3.5 w-3.5 shrink-0 accent-designerAccent"
                    />
                    <span className="flex-1 truncate">{format.name}</span>
                    <span className="text-[10px] text-textColor/40">{format.width}×{format.height}</span>
                  </label>
                ))}
              </div>
              <p className="mt-2 px-1 text-[10px] leading-relaxed text-newTableText">
                {t('designer_product_scene_format_limit', 'Up to {{count}} formats ({{requests}} backgrounds) per run.', {
                  count: MAX_PRODUCT_SCENE_FORMATS_PER_RUN,
                  requests: MAX_PRODUCT_SCENE_FORMATS_PER_RUN * 3,
                })}
              </p>
            </fieldset>
          )}
          <p className="text-[11px] leading-relaxed text-newTableText">
            {generationCount === 3
              ? t('designer_product_scene_cost_hint', 'Generates three backgrounds from one product extraction. Your product remains a separate editable layer.')
              : t('designer_product_scene_cost_hint_multi', 'Generates {{count}} backgrounds (3 per selected format) from one product extraction. Your product remains a separate editable layer.', { count: generationCount })}
          </p>
        </>
      ) : (
        <div className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto pe-1">
          {candidate.failures.length > 0 && (
            <div role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-textColor">
              {t('designer_product_scene_partial_failure', '{{names}} could not be generated. Apply the successful formats or change settings.', {
                names: candidate.failures.map((failure) => failure.name).join(', '),
              })}
            </div>
          )}
          {candidate.targets.map((target) => (
            <section
              key={target.outputId}
              role="group"
              aria-label={t('designer_product_scene_format_previews', '{{name}} previews', { name: target.name })}
              className="flex flex-col gap-2"
            >
              <div className="flex items-center justify-between gap-2 text-[12px] font-medium text-textColor/70">
                <span>{target.name}</span>
                <span className="text-[10px] text-textColor/40">{target.output.width}×{target.output.height}</span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                {target.variations.map((variation, index) => (
                  <button
                    key={variation.id}
                    type="button"
                    aria-pressed={variationIds[target.outputId] === variation.id}
                    onClick={() => setVariationIds((current) => ({
                      ...current,
                      [target.outputId]: variation.id,
                    }))}
                    className={`overflow-hidden rounded-md border-2 bg-designerCanvas p-1 transition-colors ${
                      variationIds[target.outputId] === variation.id ? 'border-designerAccent' : 'border-studioBorder hover:border-designerAccent/60'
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
            </section>
          ))}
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
              setVariationIds({});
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
          disabled={busy || (!!candidate && candidate.targets.some((target) => !variationIds[target.outputId]))}
          onClick={candidate ? apply : prepare}
          className="rounded-md bg-designerAccent px-4 py-1.5 text-[12px] text-white hover:bg-designerAccent/80 disabled:opacity-50"
        >
          {busy
            ? t('designer_processing_ellipsis', 'Processing...')
            : candidate
              ? t('designer_apply_result', 'Apply result')
              : generationCount === 3
                ? t('designer_product_scene_generate', 'Generate 3 backgrounds')
                : t('designer_product_scene_generate_count', 'Generate {{count}} backgrounds', { count: generationCount })}
        </button>
      </div>
    </div>
  );
};
