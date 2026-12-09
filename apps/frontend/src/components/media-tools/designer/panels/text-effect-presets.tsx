'use client';

import React, { FC } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import type { DesignerElement } from '../designer.store';
import { defaultStyle } from '../layer-actions';
import { usePresetPreview } from '../use-preset-preview';
import { ColorSwatch, Slider } from '../controls';
import { TextStrokeSection } from './fill-section';
import { useBrandColors } from './use-brand-colors';

export type TextEffectKind = 'arc' | 'wave' | 'circle' | 'custom' | 'gradient' | 'outline' | 'shadow' | 'extrusion';
export type TextPathMode = 'arc' | 'wave' | 'circle' | 'custom';

const WAVE_PATH_RE =
  /^M 0,\d+(\.\d+)? Q \d+(\.\d+)?,\d+(\.\d+)? \d+(\.\d+)?,\d+(\.\d+)? Q \d+(\.\d+)?,\d+(\.\d+)? \d+(\.\d+)?,\d+(\.\d+)?$/;
const CIRCLE_PATH_RE =
  /^M \d+(\.\d+)?,\d+(\.\d+)? A \d+(\.\d+)?,\d+(\.\d+)? 0 1,1 \d+(\.\d+)?,\d+(\.\d+)?$/;

export const detectTextPathMode = (element: DesignerElement | null): TextPathMode => {
  if (element?.textPath === undefined) return 'arc';
  if (element.textPath === '') return 'custom';
  if (WAVE_PATH_RE.test(element.textPath)) return 'wave';
  if (CIRCLE_PATH_RE.test(element.textPath)) return 'circle';
  return 'custom';
};

export const textEffectPatch = (
  kind: TextEffectKind,
  element: DesignerElement
): Partial<DesignerElement> => {
  const w = element.width;
  const h = element.height;
  switch (kind) {
    case 'arc':
      return { curve: 45, textPath: undefined };
    case 'wave': {
      const cy = h / 2;
      const amp = Math.max(10, h * 0.15);
      return {
        curve: 0,
        textPath: `M 0,${cy} Q ${w / 4},${cy - amp} ${w / 2},${cy} Q ${(w * 3) / 4},${cy + amp} ${w},${cy}`,
      };
    }
    case 'circle': {
      const r = Math.min(w, h) * 0.4;
      const top = h * 0.1;
      return {
        curve: 0,
        textPath: `M ${w / 2},${top} A ${r},${r} 0 1,1 ${w / 2 - 0.01},${top}`,
      };
    }
    case 'custom':
      return { curve: 0, textPath: '' };
    case 'gradient':
      return {
        fillGradient: {
          type: 'linear',
          angle: 0,
          stops: [
            { offset: 0, color: '#2B5CD3' },
            { offset: 1, color: '#A855F7' },
          ],
        },
      };
    case 'outline':
      return { textStroke: { color: '#000000', width: 2 } };
    case 'shadow':
      return { textShadow: { color: '#00000080', blur: 8, offsetX: 4, offsetY: 4 } };
    case 'extrusion':
      return {
        styles: [
          ...(element.styles || []).filter((style) => style.type !== 'extrusion'),
          defaultStyle('extrusion'),
        ],
      };
  }
};

export const textEffectResetPatch = (
  kind: TextEffectKind,
  element: DesignerElement
): Partial<DesignerElement> => {
  switch (kind) {
    case 'arc':
    case 'wave':
    case 'circle':
    case 'custom':
      return { curve: 0, textPath: undefined };
    case 'gradient':
      return { fillGradient: undefined };
    case 'outline':
      return { textStroke: undefined };
    case 'shadow':
      return { textShadow: undefined };
    case 'extrusion':
      return {
        styles: (element.styles || []).filter((style) => style.type !== 'extrusion'),
      };
  }
};

export const isTextEffectActive = (
  kind: TextEffectKind,
  element: DesignerElement
): boolean => {
  switch (kind) {
    case 'arc':
      return element.textPath === undefined && (element.curve ?? 0) !== 0;
    case 'wave':
    case 'circle':
    case 'custom':
      return detectTextPathMode(element) === kind;
    case 'gradient':
      return !!element.fillGradient;
    case 'outline':
      return !!element.textStroke;
    case 'shadow':
      return !!element.textShadow;
    case 'extrusion':
      return !!element.styles?.some(
        (style) => style.type === 'extrusion' && style.enabled !== false
      );
  }
};

export const clearTextEffectsPatch = (): Partial<DesignerElement> => ({
  curve: 0,
  textPath: undefined,
  fillGradient: undefined,
  textStroke: undefined,
  textShadow: undefined,
  styles: undefined,
});

const EFFECTS: { kind: TextEffectKind; key: string; label: string; sampleClass: string }[] = [
  { kind: 'arc', key: 'designer_path_arc', label: 'Arc text', sampleClass: '-rotate-6' },
  { kind: 'wave', key: 'designer_path_wave', label: 'Wave text', sampleClass: 'skew-y-6' },
  { kind: 'circle', key: 'designer_mask_circle', label: 'Circle text', sampleClass: 'rounded-full border border-current px-2' },
  { kind: 'custom', key: 'designer_path_custom', label: 'Custom path', sampleClass: 'italic' },
  { kind: 'gradient', key: 'designer_gradient', label: 'Gradient text', sampleClass: 'bg-gradient-to-r from-designerAccent to-promo bg-clip-text text-transparent' },
  { kind: 'outline', key: 'designer_label_outline', label: 'Text outline', sampleClass: '[text-shadow:-1px_0_currentColor,1px_0_currentColor,0_-1px_currentColor,0_1px_currentColor]' },
  { kind: 'shadow', key: 'designer_label_drop_shadow', label: 'Text shadow', sampleClass: 'drop-shadow-sm' },
  { kind: 'extrusion', key: 'designer_style_extrusion', label: '3D Extrusion', sampleClass: 'font-black [text-shadow:1px_1px_0_currentColor]' },
];

const isValidHex = (value: string) => /^#[0-9a-fA-F]{6}$/.test(value);

export const TextEffectPresets: FC<{
  store: any;
  textElements: DesignerElement[];
}> = ({ store, textElements }) => {
  const t = useT();
  const { preview, cancel } = usePresetPreview(store);
  const brandColors = useBrandColors();
  const brandEnforcement = store((s: any) => s.brandEnforcement);
  const doc = store((s: any) => s.doc);
  const currentOutput = store((s: any) => s.currentOutput);
  const currentPage = store((s: any) => s.currentPage);
  if (!textElements.length) return null;

  const selectedIds = new Set(textElements.map((element) => element.id));
  const selectedTextElements = pageChildren(doc.outputs[currentOutput], currentPage).filter(
    (element: DesignerElement) => selectedIds.has(element.id) && element.type === 'text'
  );
  if (!selectedTextElements.length) return null;

  const primary = selectedTextElements[0];
  const pathMode = detectTextPathMode(primary);
  const shadow = primary.textShadow;
  const hasEffects = selectedTextElements.some(
    (element) =>
      EFFECTS.some((effect) => isTextEffectActive(effect.kind, element)) ||
      !!element.styles?.length
  );

  const currentTextElements = () => {
    const state = store.getState();
    const output = state.doc.outputs[state.currentOutput];
    const selected = new Set(textElements.map((element) => element.id));
    return pageChildren(output, state.currentPage).filter(
      (element: DesignerElement) => selected.has(element.id) && element.type === 'text'
    );
  };

  const updateCurrent = (
    patchFor: (element: DesignerElement) => Partial<DesignerElement>,
    commit = true
  ) => {
    cancel();
    const state = store.getState();
    const current = currentTextElements();
    if (!current.length) return;
    for (const element of current) state.updateElement(element.id, patchFor(element));
    if (commit) state.pushHistory('edit_text_effects');
  };

  const previewEffect = (kind: TextEffectKind, reset: boolean) => {
    preview(Object.fromEntries(
      selectedTextElements.map((element) => [
        element.id,
        reset ? textEffectResetPatch(kind, element) : textEffectPatch(kind, element),
      ])
    ));
  };

  const previewClear = () => {
    if (!hasEffects) return;
    preview(Object.fromEntries(
      selectedTextElements.map((element) => [element.id, clearTextEffectsPatch()])
    ));
  };

  return (
    <div
      className="flex flex-col gap-4"
      role="region"
      aria-label={t('designer_effects_heading', 'Text Effects')}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
          {t('designer_effects_heading', 'Text Effects')}
        </div>
        <button
          type="button"
          disabled={!hasEffects}
          onMouseEnter={previewClear}
          onMouseLeave={cancel}
          onFocus={previewClear}
          onBlur={cancel}
          onClick={() => updateCurrent(clearTextEffectsPatch)}
          className="px-2 py-1 rounded-sm border border-studioBorder text-[10px] text-textColor/70 hover:text-textColor hover:bg-designerAccent/10 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {t('designer_clear_effects', 'Clear effects')}
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2">
        {EFFECTS.map((effect) => {
          const label = t(effect.key, effect.label);
          const active = selectedTextElements.every((element) => isTextEffectActive(effect.kind, element));
          return (
            <button
              key={effect.kind}
              type="button"
              aria-pressed={active}
              onMouseEnter={() => previewEffect(effect.kind, active)}
              onMouseLeave={cancel}
              onFocus={() => previewEffect(effect.kind, active)}
              onBlur={cancel}
              onClick={() => updateCurrent((element) =>
                active ? textEffectResetPatch(effect.kind, element) : textEffectPatch(effect.kind, element)
              )}
              className={`min-w-0 min-h-[64px] px-2 py-2 rounded-[6px] border flex flex-col items-center justify-center gap-1 transition-colors ${
                active
                  ? 'border-designerAccent bg-designerAccent/10 text-btnPrimaryAccent'
                  : 'border-studioBorder bg-newBgColorInner text-textColor hover:border-designerAccent hover:bg-designerAccent/5'
              }`}
            >
              <span aria-hidden="true" className={`h-[24px] text-[20px] leading-[24px] inline-block ${effect.sampleClass}`}>
                Ag
              </span>
              <span className="text-[11px] leading-[14px] text-center">{label}</span>
            </button>
          );
        })}
      </div>

      {pathMode === 'custom' && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="text-custom-path" className="text-[11px] text-newTextColor/60">
            {t('designer_path_custom', 'Custom')}
          </label>
          <textarea
            id="text-custom-path"
            aria-label={t('designer_path_custom', 'Custom')}
            value={primary.textPath ?? ''}
            onChange={(event) => {
              const value = event.target.value;
              updateCurrent(() => ({ textPath: value || undefined, curve: 0 }));
            }}
            placeholder={t('designer_placeholder_custom_path', 'M 0,50 Q 50,0 100,50 ...')}
            className="w-full h-[80px] px-[8px] py-[6px] rounded-[6px] bg-newBgColor border border-studioBorder text-[12px] text-textColor outline-hidden focus:border-designerAccent resize-none font-mono"
          />
        </div>
      )}

      {pathMode === 'arc' && (
        <Slider
          label={t('designer_label_arc_angle', 'Arc Angle')}
          min={-90}
          max={90}
          value={primary.curve ?? 0}
          onChange={(curve) => updateCurrent(() => ({ curve }), false)}
          onCommit={() => store.getState().pushHistory('edit_text_effects')}
        />
      )}

      {shadow && (
        <div className="flex flex-col gap-3 pt-1 border-t border-studioBorder">
          <span className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
            {t('designer_label_drop_shadow', 'Drop shadow')}
          </span>
          <ColorSwatch
            label={t('designer_label_shadow_color', 'Shadow color')}
            value={isValidHex(shadow.color) ? shadow.color : '#000000'}
            onChange={(color) =>
              updateCurrent((element) => ({
                textShadow: { ...(element.textShadow ?? shadow), color },
              }))
            }
            brandColors={brandColors}
            brandEnforcement={brandEnforcement}
          />
          <Slider
            label={t('designer_label_blur', 'Blur')}
            min={0}
            max={40}
            value={shadow.blur}
            onChange={(blur) => updateCurrent((element) => ({
              textShadow: { ...(element.textShadow ?? shadow), blur },
            }), false)}
            onCommit={() => store.getState().pushHistory('edit_text_effects')}
          />
          <Slider
            label={t('designer_label_offset_x', 'Offset X')}
            min={-40}
            max={40}
            value={shadow.offsetX}
            onChange={(offsetX) => updateCurrent((element) => ({
              textShadow: { ...(element.textShadow ?? shadow), offsetX },
            }), false)}
            onCommit={() => store.getState().pushHistory('edit_text_effects')}
          />
          <Slider
            label={t('designer_label_offset_y', 'Offset Y')}
            min={-40}
            max={40}
            value={shadow.offsetY}
            onChange={(offsetY) => updateCurrent((element) => ({
              textShadow: { ...(element.textShadow ?? shadow), offsetY },
            }), false)}
            onCommit={() => store.getState().pushHistory('edit_text_effects')}
          />
        </div>
      )}

      <TextStrokeSection
        element={primary}
        set={(patch) => updateCurrent(() => patch)}
        brandColors={brandColors}
        brandEnforcement={brandEnforcement}
      />
    </div>
  );
};
