'use client';

import React, { FC, useMemo, useRef } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { ColorSwatch } from '../controls';
import { useMediaPicker } from '../../use-media-picker';
import { isContentPackSource } from '../../content-pack-sources';
import { useContentPackImport } from '../use-content-pack-import';
import {
  fillSlot,
  templateFields,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/symbols';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { isOutputFrozen } from '@postmill-ai/nestjs-libraries/media/designer-doc/output-freeze';
import { isEffectivelyLocked } from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-tree';
import type { DesignerOutput } from '../designer.store';

/**
 * The fill-in-the-blanks form a slotted template opens with.
 *
 * A template of thirty loose layers is a maze; the point of marking slots is
 * that opening it asks three questions instead. Nothing here can change
 * structure — a slot writes one property of one element.
 */

interface TemplateFillPanelProps {
  store: ReturnType<typeof import('../designer.store').createDesignerStore>;
}

export const TemplateFillPanel: FC<TemplateFillPanelProps> = ({ store }) => {
  const t = useT();
  const toaster = useToaster();
  const importContentPack = useContentPackImport();
  const doc = store((s) => s.doc);
  const currentOutput = store((s) => s.currentOutput);
  const output = doc.outputs[currentOutput] as DesignerOutput | undefined;

  const fields = useMemo(
    () => templateFields(output?.children || []),
    [output?.children]
  );

  // `openWith` rather than a captured id: the per-open override is how this
  // hook is meant to carry which field asked, and it keeps the closure fresh.
  const picker = useMediaPicker({
    title: t('designer_choose_image', 'Choose an image'),
    kinds: ['image'],
  });

  // Text slots write live on every keystroke and commit one history entry on
  // blur. Remember whether this focus session produced an accepted write so a
  // rejected (frozen/locked/missing) edit or a bare blur never pushes a peer
  // snapshot.
  const pendingTextHistory = useRef<Record<string, boolean>>({});
  const warnedText = useRef<Record<string, boolean>>({});

  const rejectionFor = (
    elementId: string
  ): 'frozen' | 'locked' | 'missing' | null => {
    const state = store.getState();
    const current = state.doc.outputs[state.currentOutput];
    if (state.doc.mode === 'video') {
      return current?.frozen === true ? 'frozen' : 'locked';
    }
    if (!current || isOutputFrozen(current as DesignerOutput)) return 'frozen';
    const children = pageChildren(current as DesignerOutput, state.currentPage);
    const target = children.find((element) => element.id === elementId);
    if (!target) return 'missing';
    return isEffectivelyLocked(children, target) ? 'locked' : null;
  };

  const rejectionText = (reason: 'frozen' | 'locked' | 'missing') =>
    reason === 'frozen'
      ? t('designer_frozen_read_only', 'This format is frozen. Unfreeze it to edit.')
      : reason === 'missing'
        ? t('designer_slot_layer_missing', "This slot's layer is no longer available.")
        : t('designer_layer_locked', 'Layer is locked');

  const notifyRejectedWrite = (elementId: string) => {
    const state = store.getState();
    const reason = rejectionFor(elementId) ??
      (state.doc.outputs[state.currentOutput]?.frozen === true ? 'frozen' : 'locked');
    toaster.show(rejectionText(reason), 'warning');
  };

  const chooseImage = (elementId: string) =>
    picker.openWith({
      title: t('designer_choose_image', 'Choose an image'),
      kinds: ['image'],
      usageAction: 'replace',
      onSelect: async (item) => {
        if (item.type !== 'image') return false;
        // Reject a frozen format, locked layer, or missing slot target before
        // minting a licensed content-pack download; the file would otherwise
        // be stored in Files while the rejected slot write leaves it unused.
        const blocked = rejectionFor(elementId);
        if (blocked) {
          toaster.show(rejectionText(blocked), 'warning');
          return false;
        }
        let resolved = item;
        try {
          // A content-pack pick is a preview URL; mint the licensed file first
          // so the slot never stores the comp.
          resolved = await importContentPack(item);
        } catch (error) {
          toaster.show(
            (error as Error).message || t('import_failed', 'Import failed'),
            'warning'
          );
          return false;
        }
        const state = store.getState();
        const accepted = state.updateElement(elementId, {
          src: resolved.url,
          fileId: resolved.fileId,
        });
        if (!accepted) {
          const reason = rejectionFor(elementId) ??
            (state.doc.outputs[state.currentOutput]?.frozen === true ? 'frozen' : 'locked');
          const message = rejectionText(reason);
          const importedFileId = item.source === 'stock' && isContentPackSource(item.stockSource)
            ? resolved.fileId
            : undefined;
          if (importedFileId) {
            // The state changed while the license was being minted. The import
            // is already saved, so point the user directly at it instead of
            // leaving only a passive Files row.
            toaster.show(
              `${message} ${t(
                'designer_slot_import_saved',
                'The licensed image was imported and saved to Files, but the slot could not be filled.'
              )}`,
              'warning',
              `/files?highlight=${encodeURIComponent(importedFileId)}`,
              t('open_files', 'Open Files'),
              true
            );
          } else {
            toaster.show(message, 'warning');
          }
          return false;
        }
        state.pushHistory('fill_slot');
        return resolved.fileId ? [resolved.fileId] : true;
      },
    });

  if (!fields.length) {
    return (
      <p className="text-[11px] text-textColor/40 p-2">
        {t(
          'designer_no_template_slots',
          'Mark a layer as a template slot to fill it in from here.'
        )}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-3 p-2" data-testid="template-fill">
      {fields.map((field) => (
        <label key={field.elementId} className="flex flex-col gap-1">
          <span className="text-[11px] text-textColor/60">{field.slot.name}</span>

          {field.slot.kind === 'text' && (
            <input
              value={field.value}
              onChange={(e) => {
                const state = store.getState();
                const accepted = state.updateElement(
                  field.elementId,
                  fillSlot('text', e.target.value)
                );
                if (accepted) {
                  // Sticky for the whole focus session: a later rejected edit
                  // must not cancel the commit of an earlier accepted one.
                  pendingTextHistory.current[field.elementId] = true;
                  warnedText.current[field.elementId] = false;
                } else if (!warnedText.current[field.elementId]) {
                  warnedText.current[field.elementId] = true;
                  notifyRejectedWrite(field.elementId);
                }
              }}
              onBlur={() => {
                const hadAcceptedWrite = pendingTextHistory.current[field.elementId];
                pendingTextHistory.current[field.elementId] = false;
                warnedText.current[field.elementId] = false;
                if (hadAcceptedWrite) store.getState().pushHistory('fill_slot');
              }}
              className="h-[30px] px-2 rounded-md bg-newBgColor border border-studioBorder text-[12px] text-textColor outline-hidden focus:border-designerAccent"
            />
          )}

          {field.slot.kind === 'color' && (
            <ColorSwatch
              value={field.value || '#000000'}
              onChange={(hex) => {
                const state = store.getState();
                if (state.updateElement(field.elementId, fillSlot('color', hex))) {
                  state.pushHistory('fill_slot');
                } else {
                  notifyRejectedWrite(field.elementId);
                }
              }}
            />
          )}

          {field.slot.kind === 'image' && (
            <button
              type="button"
              onClick={() => chooseImage(field.elementId)}
              className="h-[30px] px-2 rounded-md border border-studioBorder text-[12px] text-textColor/80 hover:bg-boxHover text-start truncate"
            >
              {field.value
                ? field.value.split('/').pop()
                : t('designer_choose_image', 'Choose an image')}
            </button>
          )}
        </label>
      ))}
      {picker.element}
    </div>
  );
};
