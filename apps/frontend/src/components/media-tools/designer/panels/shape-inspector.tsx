'use client';

import React, { FC } from 'react';
import { ColorSwatch, SegmentedControl, Slider, Stepper } from '../controls';
import type {
  ArrowHead,
  LineCap,
  LineJoin,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/stroke-style';
import { WARP_PRESETS } from '@postmill-ai/nestjs-libraries/media/designer-doc/warp';
import type { DesignerElement } from '../designer.store';
import { useBrandColors } from './use-brand-colors';
import { ShadowSection, BackdropSection } from './shadow-section';
import { FillSection } from './fill-section';
import { CornerRadiusControl } from './corner-radius-control';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { InspectorTabGroup, type InspectorTabKey } from './inspector-tabs';
import { activateGradientTool } from '../gradient-draft';

interface ShapeInspectorProps {
  element: DesignerElement;
  ids: string[];
  store: any;
  tab?: InspectorTabKey;
}

/** The three dash patterns worth a one-click preset; the rest is Illustrator. */
const DASH_PRESETS: { key: string; label: string; labelKey: string; dash?: number[] }[] = [
  { key: 'solid', label: 'Solid', labelKey: 'designer_dash_solid' },
  { key: 'dashed', label: 'Dashed', labelKey: 'designer_dash_dashed', dash: [10, 6] },
  { key: 'dotted', label: 'Dotted', labelKey: 'designer_dash_dotted', dash: [1, 5] },
];

const ARROW_HEADS: { value: ArrowHead; label: string; labelKey: string }[] = [
  { value: 'none', label: 'None', labelKey: 'designer_arrow_none' },
  { value: 'arrow', label: 'Arrow', labelKey: 'designer_arrow_arrow' },
  { value: 'triangle', label: 'Triangle', labelKey: 'designer_arrow_triangle' },
  { value: 'circle', label: 'Circle', labelKey: 'designer_arrow_circle' },
  { value: 'square', label: 'Square', labelKey: 'designer_arrow_square' },
  { value: 'bar', label: 'Bar', labelKey: 'designer_arrow_bar' },
];

export const ShapeInspector: FC<ShapeInspectorProps> = ({
  element,
  ids,
  store,
  tab,
}) => {
  const t = useT();
  const updateElements = store((s: any) => s.updateElements);
  const updateElementsSilent = store((s: any) => s.updateElementsSilent);
  const brandColors = useBrandColors();
  const brandEnforcement = store((s: any) => s.brandEnforcement);

  const set = (u: Partial<DesignerElement>, commit = true) =>
    commit ? updateElements(ids, u) : updateElementsSilent(ids, u);
  /** Stroke options merge — writing the whole object would drop the other keys. */
  const setStroke = (u: Partial<NonNullable<DesignerElement['strokeStyle']>>) =>
    set({ strokeStyle: { ...(element.strokeStyle || {}), ...u } });

  const dashKey =
    DASH_PRESETS.find(
      (d) => JSON.stringify(d.dash || []) === JSON.stringify(element.strokeStyle?.dash || [])
    )?.key || 'solid';


  /** Pen output shares this inspector; a few controls only mean something on a shape. */
  const isPath = element.type === 'path';
  /** An open path fills its chord, so both renderers skip the fill entirely. */
  const canFill = !isPath || !!element.closed;

  return (
    <div className="space-y-3">
      <InspectorTabGroup for="style" active={tab}>
      {canFill && (
        <FillSection
          element={element}
          set={set}
          onCommit={() => store.getState().pushHistory()}
          onDraw={() => activateGradientTool(store, element)}
          brandColors={brandColors}
          brandEnforcement={brandEnforcement}
        />
      )}

      <div className="space-y-2">
        <div className="text-[11px] text-textColor/50">{t('designer_label_stroke', 'Stroke')}</div>
        <ColorSwatch
          label={t('color', 'Color')}
          value={element.stroke || '#000000'}
          onChange={(hex) => set({ stroke: hex })}
          brandColors={brandColors}
          brandEnforcement={brandEnforcement}
        />
        <Stepper
          label={t('designer_label_width', 'Width')}
          min={0}
          max={40}
          value={element.strokeWidth || 0}
          onChange={(n) => set({ strokeWidth: n })}
        />

        {/* The Illustrator options. Only worth showing once there is a stroke
            to shape — a dash pattern on a zero-width line is invisible. */}
        {(element.strokeWidth || 0) > 0 && (
          <div className="space-y-2">
            <SegmentedControl
              value={dashKey}
              options={DASH_PRESETS.map((d) => ({
                value: d.key,
                label: t(d.labelKey, d.label),
              }))}
              onChange={(key) => {
                const preset = DASH_PRESETS.find((d) => d.key === key);
                setStroke({ dash: preset?.dash });
              }}
            />
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-textColor/50">{t('designer_line_cap', 'Cap')}</span>
                <select
                  value={element.strokeStyle?.lineCap || 'butt'}
                  onChange={(e) => setStroke({ lineCap: e.target.value as LineCap })}
                  className="h-[28px] px-2 rounded-md bg-newBgColor border border-studioBorder text-[12px] text-textColor outline-hidden"
                >
                  <option value="butt">{t('designer_cap_butt', 'Butt')}</option>
                  <option value="round">{t('designer_cap_round', 'Round')}</option>
                  <option value="square">{t('designer_cap_square', 'Square')}</option>
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-textColor/50">{t('designer_line_join', 'Join')}</span>
                <select
                  value={element.strokeStyle?.lineJoin || 'miter'}
                  onChange={(e) => setStroke({ lineJoin: e.target.value as LineJoin })}
                  className="h-[28px] px-2 rounded-md bg-newBgColor border border-studioBorder text-[12px] text-textColor outline-hidden"
                >
                  <option value="miter">{t('designer_join_miter', 'Miter')}</option>
                  <option value="round">{t('designer_join_round', 'Round')}</option>
                  <option value="bevel">{t('designer_join_bevel', 'Bevel')}</option>
                </select>
              </label>
            </div>

            {/* Arrowheads only mean anything on an open stroke. */}
            {(element.shape === 'line' || element.type === 'path') && (
              <div className="grid grid-cols-2 gap-2">
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-textColor/50">
                    {t('designer_arrow_start', 'Start')}
                  </span>
                  <select
                    value={element.strokeStyle?.arrowStart || 'none'}
                    onChange={(e) => setStroke({ arrowStart: e.target.value as ArrowHead })}
                    className="h-[28px] px-2 rounded-md bg-newBgColor border border-studioBorder text-[12px] text-textColor outline-hidden"
                  >
                    {ARROW_HEADS.map((h) => (
                      <option key={h.value} value={h.value}>{t(h.labelKey, h.label)}</option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-textColor/50">
                    {t('designer_arrow_end', 'End')}
                  </span>
                  <select
                    value={element.strokeStyle?.arrowEnd || 'none'}
                    onChange={(e) => setStroke({ arrowEnd: e.target.value as ArrowHead })}
                    className="h-[28px] px-2 rounded-md bg-newBgColor border border-studioBorder text-[12px] text-textColor outline-hidden"
                  >
                    {ARROW_HEADS.map((h) => (
                      <option key={h.value} value={h.value}>{t(h.labelKey, h.label)}</option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Warp — the deformation is non-destructive, so the geometry above is
          untouched and dialling Bend back to 0 restores the original. */}
      <div className="space-y-2 pt-1 border-t border-studioBorder">
        <label htmlFor="shape-warp-preset" className="text-[11px] text-textColor/50">
          {t('designer_label_warp', 'Warp')}
        </label>
        <select
          id="shape-warp-preset"
          value={element.warp?.preset || ''}
          onChange={(e) =>
            set({
              warp: e.target.value
                ? {
                    ...(element.warp || {}),
                    preset: e.target.value as NonNullable<DesignerElement['warp']>['preset'],
                    // A preset with no bend is the identity, which reads as
                    // "nothing happened" — start it somewhere visible.
                    bend: element.warp?.bend ?? 30,
                  }
                : undefined,
            })
          }
          className="w-full h-[28px] px-2 rounded-md bg-newBgColor border border-studioBorder text-[12px] text-textColor outline-hidden"
        >
          <option value="">{t('designer_warp_none', 'None')}</option>
          {WARP_PRESETS.map((p) => (
            <option key={p.value} value={p.value}>
              {t(`designer_warp_${p.value}`, p.label)}
            </option>
          ))}
        </select>

        {element.warp?.preset && (
          <>
            <Slider
              label={t('designer_label_bend', 'Bend')}
              min={-100}
              max={100}
              value={element.warp.bend ?? 0}
              onChange={(n) => set({ warp: { ...element.warp!, bend: n } })}
            />
            <Slider
              label={t('designer_label_distort_h', 'Horizontal distortion')}
              min={-100}
              max={100}
              value={element.warp.distortH ?? 0}
              onChange={(n) => set({ warp: { ...element.warp!, distortH: n } })}
            />
            <Slider
              label={t('designer_label_distort_v', 'Vertical distortion')}
              min={-100}
              max={100}
              value={element.warp.distortV ?? 0}
              onChange={(n) => set({ warp: { ...element.warp!, distortV: n } })}
            />
          </>
        )}
      </div>

      </InspectorTabGroup>

      <InspectorTabGroup for="layout" active={tab}>
      {/* Star points and polygon sides were set once from the tool options bar
          at creation and appeared in NO inspector — draw a five-point star and
          you could never make it six. */}
      {element.shape === 'star' && (
        <>
          <Stepper
            label={t('designer_label_points', 'Points')}
            min={3}
            max={24}
            value={element.sides || 5}
            onChange={(n) => set({ sides: n })}
          />
          <Slider
            label={t('designer_label_inner_radius', 'Inner radius')}
            min={10}
            max={90}
            suffix="%"
            value={Math.round((element.innerRatio ?? 0.5) * 100)}
            onChange={(n) => set({ innerRatio: n / 100 })}
          />
        </>
      )}

      {element.shape === 'polygon' && (
        <Stepper
          label={t('designer_label_sides', 'Sides')}
          min={3}
          max={24}
          value={element.sides || 6}
          onChange={(n) => set({ sides: n })}
        />
      )}
      </InspectorTabGroup>

      <InspectorTabGroup for="style" active={tab}>
      {/* borderRadius is a Rect prop — neither renderer reads it for a path. */}
      {!isPath && (
        <CornerRadiusControl
          value={element.borderRadius}
          width={element.width}
          height={element.height}
          onChange={(borderRadius) => set({ borderRadius })}
        />
      )}

      <BackdropSection element={element} set={set} />

      <ShadowSection
        element={element}
        set={set}
        brandColors={brandColors}
        brandEnforcement={brandEnforcement}
      />
      </InspectorTabGroup>
    </div>
  );
};
