'use client';

import React, { FC } from 'react';
import { ColorSwatch, SegmentedControl, Stepper } from '../controls';
import { GradientEditor } from '../controls/gradient-editor';
import type {
  DesignerGradient,
  DesignerTextStroke,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

type FillFields = {
  fill?: string;
  fillGradient?: DesignerGradient;
};

export const FillSection: FC<{
  element: FillFields;
  /** Return `false` when the write was rejected (e.g. a frozen format). */
  set: (patch: Partial<FillFields>, commit?: boolean) => boolean | void;
  onCommit?: () => void;
  onDraw?: () => void;
  label?: string;
  defaultColor?: string;
  brandColors?: string[];
  brandEnforcement?: boolean;
  colorTriggerRef?: React.RefObject<HTMLButtonElement | null>;
}> = ({ element, set, onCommit, onDraw, label, defaultColor = '#2B5CD3', brandColors, brandEnforcement, colorTriggerRef }) => {
  const t = useT();
  const isGradient = !!element.fillGradient?.stops?.length;

  return (
    <div className="space-y-2">
      <SegmentedControl
        value={isGradient ? 'gradient' : 'solid'}
        options={[
          { value: 'solid', label: t('designer_fill_solid', 'Solid') },
          { value: 'gradient', label: t('designer_gradient', 'Gradient') },
        ]}
        onChange={(v) => {
          const nextIsGradient = v === 'gradient';
          // Switching to gradient seeds a ramp from the solid fill; the active
          // segment clicked again is not a request to re-seed it, which would
          // replace every authored stop and the angle with the defaults.
          if (nextIsGradient === isGradient) return;
          set({
            fillGradient: nextIsGradient
              ? {
                  type: 'linear',
                  angle: 0,
                  stops: [
                    { offset: 0, color: element.fill || defaultColor },
                    { offset: 1, color: '#FFFFFF' },
                  ],
                }
              : undefined,
          });
        }}
      />

      {isGradient ? (
        <GradientEditor
          value={element.fillGradient as DesignerGradient}
          onChange={(fillGradient) => set({ fillGradient }, false)}
          onCommit={onCommit}
          brandColors={brandColors}
          brandEnforcement={brandEnforcement}
        />
      ) : (
        <ColorSwatch
          triggerRef={colorTriggerRef}
          label={label || t('fill_button', 'Fill')}
          value={element.fill || defaultColor}
          onChange={(hex) => set({ fill: hex })}
          brandColors={brandColors}
          brandEnforcement={brandEnforcement}
        />
      )}
      {onDraw && (
        <button
          type="button"
          onClick={onDraw}
          className="min-h-[30px] rounded-sm border border-studioBorder text-[11px] text-textColor hover:bg-boxHover"
        >
          {t('designer_draw_gradient', 'Draw on canvas')}
        </button>
      )}
    </div>
  );
};

export const TextStrokeSection: FC<{
  element: { textStroke?: DesignerTextStroke };
  set: (patch: { textStroke?: DesignerTextStroke }) => void;
  brandColors?: string[];
  brandEnforcement?: boolean;
}> = ({ element, set, brandColors, brandEnforcement }) => {
  const t = useT();
  const outline = element.textStroke;
  return (
    <div className="flex flex-col gap-2 pt-1 border-t border-studioBorder">
      <div className="flex items-center justify-between">
        <span className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
          {t('designer_label_outline', 'Outline')}
        </span>
        <button
          type="button"
          role="switch"
          aria-label={t('designer_label_outline', 'Outline')}
          aria-checked={!!outline}
          onClick={() =>
            set({ textStroke: outline ? undefined : { color: '#000000', width: 2 } })
          }
          className={`relative w-[40px] h-[22px] rounded-full transition-colors ${
            outline ? 'bg-designerAccent' : 'bg-studioBorder'
          }`}
        >
          <span
            className={`absolute top-[2px] left-[2px] w-[18px] h-[18px] rounded-full bg-white transition-transform ${
              outline ? 'translate-x-[18px]' : ''
            }`}
          />
        </button>
      </div>
      {outline && (
        <div className="flex flex-col gap-3">
          <ColorSwatch
            label={t('designer_label_outline_color', 'Outline color')}
            value={outline.color || '#000000'}
            onChange={(color) => set({ textStroke: { ...outline, color } })}
            brandColors={brandColors}
            brandEnforcement={brandEnforcement}
          />
          <Stepper
            label={t('designer_label_outline_width', 'Outline width')}
            min={0}
            max={20}
            step={1}
            value={outline.width}
            onChange={(width) => set({ textStroke: { ...outline, width } })}
          />
        </div>
      )}
    </div>
  );
};
