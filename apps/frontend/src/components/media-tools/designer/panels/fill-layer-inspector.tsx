'use client';

import React, { FC } from 'react';
import { ColorSwatch, SegmentedControl } from '../controls';
import { GradientEditor } from '../controls/gradient-editor';
import { useBrandColors } from './use-brand-colors';
import type { DesignerElement } from '../designer.store';
import type {
  DesignerFillStyle,
  DesignerGradient,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { InspectorTabGroup, type InspectorTabKey } from './inspector-tabs';
import { activateGradientTool } from '../gradient-draft';

/**
 * The settings of a fill layer.
 *
 * A `fill` layer could be ADDED and never edited — the inspector routed text,
 * image, shape, path, icon and adjustment layers to a panel and fill layers to
 * nothing at all, so whatever colour it was created with was the colour it kept
 * forever.
 */
export const FillLayerInspector: FC<{
  element: DesignerElement;
  ids: string[];
  store: any;
  tab?: InspectorTabKey;
}> = ({ element, ids, store, tab }) => {
  const t = useT();
  const brandColors = useBrandColors();
  const brandEnforcement = store((s: any) => s.brandEnforcement);
  const updateElements = store((s: any) => s.updateElements);
  const updateElementsSilent = store((s: any) => s.updateElementsSilent);

  const style: DesignerFillStyle = element.fillStyle || { type: 'solid', color: '#2B5CD3' };
  const set = (next: Partial<DesignerFillStyle>, commit = true) =>
    (commit ? updateElements : updateElementsSilent)(ids, {
      fillStyle: { ...style, ...next },
    } as Partial<DesignerElement>);

  return (
    <InspectorTabGroup for="style" active={tab}>
      <button
        type="button"
        onClick={() => activateGradientTool(store, element)}
        disabled={element.locked || element.hidden}
        className="mb-2 min-h-[30px] rounded-sm border border-studioBorder text-[11px] text-textColor hover:bg-boxHover disabled:opacity-40"
      >
        {t('designer_draw_gradient', 'Draw on canvas')}
      </button>
      <SegmentedControl
        value={style.type}
        options={[
          { value: 'solid', label: t('designer_fill_solid', 'Solid') },
          { value: 'gradient', label: t('designer_gradient', 'Gradient') },
        ]}
        onChange={(v) => set({ type: v as DesignerFillStyle['type'] })}
      />

      {style.type === 'gradient' ? (
        <GradientEditor
          value={style.gradient as DesignerGradient}
          onChange={(g) => set({ gradient: g }, false)}
          onCommit={() => store.getState().pushHistory()}
          brandColors={brandColors}
          brandEnforcement={brandEnforcement}
        />
      ) : (
        <ColorSwatch
          label={t('color', 'Color')}
          value={style.color || '#2B5CD3'}
          onChange={(hex) => set({ color: hex })}
          brandColors={brandColors}
          brandEnforcement={brandEnforcement}
        />
      )}
    </InspectorTabGroup>
  );
};
