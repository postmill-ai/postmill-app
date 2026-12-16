'use client';

import React, { FC, useCallback, useRef, useState } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useDecisionModal, useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { PanelSkeletonGrid, PanelError } from './panel-states';
import { VersionCompareDialog, type DesignVersionMeta } from './version-compare-dialog';
import type { DesignAutosave } from '../designer-autosave';

/**
 * Version history (server-persisted, unlike the in-memory History panel).
 *
 * Lists the design's DesignVersion rows (metadata only — the doc stays on the
 * server until restore). Restore is non-destructive twice over: the server
 * snapshots the live doc as an `auto` version before overwriting, and the
 * restored doc lands in the store as a NEW history entry (undoable in-session)
 * rather than a loadDesign reset — so an active collab session picks it up
 * through the normal store → Yjs sync.
 */

interface VersionsPanelProps {
  store: ReturnType<typeof import('../designer.store').createDesignerStore>;
  onSaveVersion: () => void;
  /**
   * The designer's save pipeline. Restore keeps the restored document dirty
   * until this pipeline persists it, so a pre-restore write cannot outlive the
   * restore and be shown as Saved.
   */
  designAutosave?: DesignAutosave;
}

export const VersionsPanel: FC<VersionsPanelProps> = ({ store, onSaveVersion, designAutosave }) => {
  const fetch = useFetch();
  const t = useT();
  const toaster = useToaster();
  const decision = useDecisionModal();
  const modals = useModals();
  const designId = store((s) => s.designId);
  const [busyId, setBusyId] = useState<string | null>(null);

  const { data, error, isLoading, mutate } = useSWR(
    designId ? `design-versions-${designId}` : null,
    async () => {
      const res = await fetch(`/media/designs/${designId}/versions`);
      if (!res.ok) throw new Error('Failed to load versions');
      return res.json() as Promise<DesignVersionMeta[]>;
    },
    { keepPreviousData: true }
  );

  const saveAction = (
    <div className="p-2 border-b border-studioBorder/50">
      <button
        type="button"
        onClick={onSaveVersion}
        className="w-full px-3 py-1.5 rounded-md text-[12px] bg-designerAccent text-white hover:bg-designerAccent/80 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
      >
        {t('designer_save_version', 'Save version')}
      </button>
    </div>
  );

  const handleRestore = useCallback(
    async (version: DesignVersionMeta) => {
      const approved = await decision.open({
        title: t('designer_restore_version_title', 'Restore this version?'),
        description: t(
          'designer_restore_version_confirm',
          'The current design is saved as an automatic safety snapshot first, so you can undo this later.'
        ),
        approveLabel: t('designer_restore_version', 'Restore'),
        cancelLabel: t('cancel', 'Cancel'),
      });
      if (!approved || !designId) return false;
      const requestDoc = store.getState().doc;
      const requestSession = store.getState().designSession;
      setBusyId(version.id);
      // Drop writes captured before the restore. One may still be waiting on a
      // preview upload; it must not PUT the pre-restore document after the
      // restore request has overwritten it on the server.
      designAutosave?.invalidatePendingWrites(designId);
      try {
        // The server takes the safety snapshot and overwrites the design doc;
        // the response is the updated design.
        const res = await fetch(`/media/designs/${designId}/versions/${version.id}/restore`, {
          method: 'POST',
        });
        if (!res.ok) throw new Error('restore failed');
        const updated = await res.json();
        const current = store.getState();
        if (current.designId !== designId || current.designSession !== requestSession) {
          throw new Error('restore superseded');
        }
        if (current.doc !== requestDoc) {
          current.replaceDocTrusted(current.doc);
          mutate();
          throw new Error('restore superseded');
        }
        // New history entry (undoable in-session), NOT loadDesign: a store
        // reset would wipe the undo stack and bypass the collab Yjs sync,
        // which watches store doc changes.
        store.getState().replaceDocTrusted(updated.doc);
        store.getState().pushHistory('restore_version');
        store.getState().setDesignUpdatedAt(typeof updated.updatedAt === 'string' ? updated.updatedAt : null);
        toaster.show(t('designer_version_restored', 'Version restored'), 'success');
        mutate();
        if (designAutosave) {
          // Keep the restored doc dirty until it is durable. persistRestored
          // queues behind any still-settling pre-restore write and only then
          // marks the design saved (including a pending local rename).
          try {
            await designAutosave.persistRestored(store.getState().doc);
          } catch {
            // The write pipeline reports its own failures and retries; the
            // restore itself already succeeded.
          }
        }
        return true;
      } catch {
        // Invalidation may have dropped a pending save; resave the current doc.
        if (designAutosave && store.getState().isDirty) {
          designAutosave.save(store.getState().doc);
        }
        toaster.show(t('designer_restore_failed', 'Failed to restore version'), 'warning');
        return false;
      } finally {
        setBusyId(null);
      }
    },
    [decision, designAutosave, designId, fetch, store, toaster, t, mutate]
  );

  const handlePreview = useCallback((version: DesignVersionMeta) => {
    if (!designId) return;
    const currentDoc = store.getState().doc;
    modals.openModal({
      title: t('designer_compare_version', 'Compare version'),
      size: 960,
      children: (close: () => void) => (
        <VersionCompareDialog
          designId={designId}
          version={version}
          currentDoc={currentDoc}
          fetch={fetch}
          onRestore={() => handleRestore(version)}
          onClose={close}
        />
      ),
    });
  }, [designId, fetch, handleRestore, modals, store, t]);

  const handleDelete = useCallback(
    async (version: DesignVersionMeta) => {
      const approved = await decision.open({
        title: t('designer_delete_version_title', 'Delete version?'),
        description: t(
          'designer_delete_version_confirm',
          'This version snapshot will be permanently deleted.'
        ),
        approveLabel: t('delete', 'Delete'),
        cancelLabel: t('cancel', 'Cancel'),
        approveDanger: true,
      });
      if (!approved || !designId) return;
      setBusyId(version.id);
      try {
        await fetch(`/media/designs/${designId}/versions/${version.id}`, { method: 'DELETE' });
        mutate();
      } finally {
        setBusyId(null);
      }
    },
    [decision, designId, fetch, mutate, t]
  );

  if (!designId) {
    return (
      <div className="flex flex-col">
        {saveAction}
        <div className="p-4 text-[12px] text-newTextColor/60 text-center">
          {t('designer_no_versions', 'No versions yet. Save a version to keep a named snapshot.')}
        </div>
      </div>
    );
  }

  if (isLoading && !data) {
    return (
      <div className="flex flex-col">
        {saveAction}
        <PanelSkeletonGrid count={4} columnsClassName="grid-cols-1" aspectClassName="aspect-video" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="flex flex-col">
        {saveAction}
        <PanelError
          message={t('designer_versions_failed', 'Failed to load versions')}
          onRetry={() => mutate()}
        />
      </div>
    );
  }

  const versions: DesignVersionMeta[] = data || [];

  return (
    <div className="flex flex-col">
      {saveAction}
      <div className="flex flex-col max-h-[360px] overflow-y-auto p-2 gap-1" role="list" aria-label={t('designer_versions', 'Versions')}>
      {versions.length === 0 && (
        <div className="text-[12px] text-newTextColor/60 text-center py-6">
          {t('designer_no_versions', 'No versions yet. Save a version to keep a named snapshot.')}
        </div>
      )}
      {versions.map((v) => (
        <div
          key={v.id}
          role="listitem"
          className="flex items-center gap-2 px-2 py-1.5 rounded-md border border-studioBorder/50 hover:bg-studioBorder/10"
        >
          {v.previewDataUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- data URL snapshot
            <img src={v.previewDataUrl} alt="" className="w-10 h-10 rounded-sm object-cover shrink-0 bg-white" />
          ) : (
            <div className="w-10 h-10 rounded-sm bg-studioBorder/20 shrink-0" />
          )}
          <div className="flex-1 min-w-0">
            <div className="text-[12px] text-textColor truncate">
              {v.name ||
                t('designer_version_untitled', 'Version {{date}}', {
                  date: new Date(v.createdAt).toLocaleString(),
                  interpolation: { escapeValue: false },
                })}
            </div>
            <div className="text-[10px] text-newTextColor/60">
              {new Date(v.createdAt).toLocaleString()} · {v.width}×{v.height}
              {v.auto && (
                <span className="ml-1 px-1 rounded-sm bg-studioBorder/30 text-[9px] uppercase tracking-wide">
                  {t('designer_version_auto', 'Auto')}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            disabled={busyId === v.id}
            onClick={() => handlePreview(v)}
            className="px-2 py-1 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-boxHover disabled:opacity-50 shrink-0"
          >
            {t('designer_preview_version', 'Preview')}
          </button>
          <button
            type="button"
            disabled={busyId === v.id}
            onClick={() => handleRestore(v)}
            className="px-2 py-1 rounded-sm text-[11px] bg-designerAccent text-white hover:bg-designerAccent/80 disabled:opacity-50 shrink-0"
          >
            {t('designer_restore_version', 'Restore')}
          </button>
          <button
            type="button"
            disabled={busyId === v.id}
            onClick={() => handleDelete(v)}
            aria-label={t('designer_delete_version_title', 'Delete version?')}
            className="w-6 h-6 flex items-center justify-center rounded-sm text-[11px] text-dangerText hover:bg-red-500/20 disabled:opacity-50 shrink-0"
          >
            ×
          </button>
        </div>
      ))}
      </div>
    </div>
  );
};

/**
 * Save Version dialog: optional name plus the current design snapshot. The
 * normal save flow creates an unsaved design first so the version has an id.
 */
export const SaveVersionDialog: FC<{
  store: VersionsPanelProps['store'];
  onClose: () => void;
  saveDesign: () => Promise<boolean>;
}> = ({ store, onClose, saveDesign }) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const { mutate } = useSWRConfig();
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const save = useCallback(async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      // A first save mints the design id; versions attach to it.
      const saved = await saveDesign();
      if (!saved) return;
      const designId = store.getState().designId;
      if (!designId) throw new Error('no design');
      const res = await fetch(`/media/designs/${designId}/versions`, {
        method: 'POST',
        body: JSON.stringify({ name: name.trim() || undefined }),
      });
      if (!res.ok) throw new Error('save failed');
      void mutate(`design-versions-${designId}`).catch(() => undefined);
      toaster.show(t('designer_version_saved', 'Version saved'), 'success');
      onClose();
    } catch {
      toaster.show(t('designer_version_save_failed', 'Failed to save version'), 'warning');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [saveDesign, store, fetch, name, mutate, toaster, t, onClose]);

  return (
    <div className="flex flex-col gap-3 w-[320px] max-w-full">
      <input
        autoFocus
        value={name}
        disabled={saving}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void save();
          }
        }}
        placeholder={t('designer_version_name_placeholder', 'Version name (optional)')}
        aria-label={t('designer_version_name_placeholder', 'Version name (optional)')}
        className="h-9 rounded-md border border-studioBorder bg-newBgColor px-3 text-[13px] text-textColor outline-hidden focus:border-designerAccent"
      />
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="px-3 py-1.5 rounded-md text-[12px] border border-studioBorder text-textColor hover:bg-boxHover"
        >
          {t('cancel', 'Cancel')}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={save}
          className="px-3 py-1.5 rounded-md text-[12px] bg-designerAccent text-white hover:bg-designerAccent/80 disabled:opacity-50"
        >
          {t('designer_save_version', 'Save version')}
        </button>
      </div>
    </div>
  );
};

export default VersionsPanel;
