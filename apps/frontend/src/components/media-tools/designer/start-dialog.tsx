'use client';

import React, { FC, useCallback, useMemo, useRef, useState } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { MyDesignsPanel } from './panels/my-designs-panel';
import { TemplatesPanel } from './panels/templates-panel';
import { groupFormatPresets, preferredPresetIds, sortFormatPresetsByPreference } from './format-presets';
import { FormatIcon } from './format-icon';
import { useBrandKit } from './brand-kit-context';
import type { BulkCreateSource } from './bulk-create-dialog';
import { beginDesignImport, settleDesignImport } from './design-import-guard';
import { defaultDesignName } from './design-name';
import { readErrorMessage } from './read-error-message';

type StoreApi = ReturnType<typeof import('./designer.store').createDesignerStore>;
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

interface StartDialogProps {
  store: StoreApi;
  fetchFn: FetchLike;
  onImportSuccess: (designId: string) => void;
  onBulkCreate: (source: BulkCreateSource) => void;
  initialBatchId?: string;
  /** Called once a design has been created or opened — closes the dialog. */
  onDone: () => void;
}

type Step = 'home' | 'formats' | 'custom' | 'bulk';

const FORMAT_GROUPS = groupFormatPresets();

// `ig-reel`/`tiktok` are tagged category:'story' but are video surfaces
// (they have dedicated category:'video' twins `reel`/`tiktok-video`),
// so keep them out of the photo list.
const VIDEO_SURFACE_IDS = new Set(['ig-reel', 'tiktok']);

// Required startup modal over the editor (no dismiss): the user must Open an
// existing design/template, or create a New one and pick ≥1 format. This
// replaces the silent "blank → Instagram Post" default.
export const StartDialog: FC<StartDialogProps> = ({ store, fetchFn, onImportSuccess, onBulkCreate, initialBatchId, onDone }) => {
  const translate = useT();
  const toaster = useToaster();
  const [step, setStep] = useState<Step>('home');
  const [mode, setMode] = useState<'image' | 'video'>('image');
  const [tab, setTab] = useState<'my-designs' | 'templates'>('my-designs');
  const [selected, setSelected] = useState<string[]>([]);
  const [cw, setCw] = useState('1080');
  const [ch, setCh] = useState('1080');
  const importInputRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  // Any newer start/open action must beat an import response that was already
  // in flight; a second import selection also supersedes the first.
  const intentSequenceRef = useRef(0);
  const importSequenceRef = useRef(0);
  const { activeBrand } = useBrandKit();

  const presets = useMemo(() => {
    const modePresets = FORMAT_GROUPS[mode]
      .flatMap((group) => group.presets)
      .filter((preset) =>
        mode === 'video'
          ? preset.category !== 'custom'
          : preset.category !== 'custom' && !VIDEO_SURFACE_IDS.has(preset.id),
      );
    return sortFormatPresetsByPreference(modePresets, activeBrand?.preferredFormats || []);
  }, [activeBrand?.preferredFormats, mode]);

  const startNew = (m: 'image' | 'video') => {
    intentSequenceRef.current += 1;
    setMode(m);
    const preferred = preferredPresetIds(activeBrand?.preferredFormats || [], m)
      .filter((id) => m === 'video' ? id !== 'custom' : id !== 'custom' && !VIDEO_SURFACE_IDS.has(id));
    setSelected(m === 'video' ? preferred.slice(0, 1) : preferred);
    setStep('formats');
  };

  const toggle = useCallback(
    (id: string) => {
      // Image supports multiple output tabs; video is single-output.
      if (mode === 'video') {
        setSelected((cur) => (cur[0] === id ? [] : [id]));
      } else {
        setSelected((cur) => (cur.includes(id) ? cur.filter((p) => p !== id) : [...cur, id]));
      }
    },
    [mode]
  );

  const createFromFormats = useCallback(() => {
    intentSequenceRef.current += 1;
    const found = selected
      .map((id) => presets.find((p) => p.id === id))
      .filter(Boolean) as typeof presets;
    if (!found.length) return;
    const first = found[0];
    const s = store.getState();
    s.reset(first.width, first.height);
    s.resizeOutput(0, first.width, first.height, first.id, first.name);
    s.setDesignName(defaultDesignName(first.name));
    if (mode === 'video') {
      s.setMode('video');
    } else {
      found.slice(1).forEach((p) =>
        s.addOutput({ formatId: p.id, name: p.name, width: p.width, height: p.height })
      );
    }
    s.setCurrentOutput(0);
    onDone();
  }, [selected, presets, mode, store, onDone]);

  const createCustom = useCallback(() => {
    intentSequenceRef.current += 1;
    const w = parseInt(cw, 10);
    const h = parseInt(ch, 10);
    if (!(w > 0 && h > 0)) return;
    const s = store.getState();
    s.reset(w, h);
    s.resizeOutput(0, w, h, mode === 'video' ? 'custom-video' : 'custom', `${w}×${h}`);
    s.setDesignName(defaultDesignName(translate('designer_custom_size_title', 'Custom size')));
    if (mode === 'video') s.setMode('video');
    s.setCurrentOutput(0);
    onDone();
  }, [cw, ch, mode, store, onDone, translate]);

  const openDesign = useCallback(
    async (d: { id: string }) => {
      intentSequenceRef.current += 1;
      const res = await fetchFn(`/media/designs/${d.id}`);
      if (!res.ok) return;
      const full = await res.json();
      store.getState().loadDesign(full.doc, full.id, full.name, null, full.batch, {
        folder: full.folder,
        updatedAt: full.updatedAt,
        isUserNamed: full.isUserNamed,
      });
      onImportSuccess(full.id);
      onDone();
    },
    [fetchFn, store, onImportSuccess, onDone]
  );

  const openBulkDesign = useCallback(async (design: { id: string }) => {
    intentSequenceRef.current += 1;
    const response = await fetchFn(`/media/designs/${design.id}`);
    if (!response.ok) return;
    const full = await response.json();
    if (full.doc.mode !== 'image') return;
    store.getState().loadDesign(full.doc, full.id, full.name, null, full.batch, {
      folder: full.folder,
      updatedAt: full.updatedAt,
      isUserNamed: full.isUserNamed,
    });
    onImportSuccess(full.id);
    onDone();
    onBulkCreate({ kind: 'design', id: full.id, name: full.name });
  }, [fetchFn, onBulkCreate, onDone, onImportSuccess, store]);

  const openBulkTemplate = useCallback((source: BulkCreateSource) => {
    intentSequenceRef.current += 1;
    if (source.doc) {
      store.getState().loadDesign(source.doc, null, source.name, source.id);
    }
    onBulkCreate(source);
  }, [onBulkCreate, store]);

  // `.pdesign` / raw `.json` import — the server creates a NEW design
  // (re-minted ids) and returns it; opening it is exactly the openDesign flow.
  const importDesignFile = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      if (file.size > 1024 * 1024 * 1024) {
        toaster.show(
          translate('designer_import_too_large', 'Design file is too large (max 1 GB)'),
          'warning'
        );
        return;
      }
      const importSequence = ++importSequenceRef.current;
      const intentSequence = ++intentSequenceRef.current;
      const importToken = beginDesignImport(store, intentSequence);
      setImporting(true);
      try {
        const form = new FormData();
        form.append('file', file, file.name);
        const res = await fetchFn('/media/designs/import', { method: 'POST', body: form });
        if (!res.ok) {
          throw new Error(await readErrorMessage(
            res,
            translate('designer_import_failed', 'Failed to import the design file')
          ));
        }
        const outcome = await settleDesignImport(
          store,
          importToken,
          () => intentSequenceRef.current
        );
        if (outcome !== 'adopt') {
          // A newer file selection owns this response and stays silent; any
          // other action that overtook the import still warns, because the
          // server already created the design.
          if (outcome !== 'superseded' || importSequenceRef.current === importSequence) {
            toaster.show(
              translate(
                'designer_import_stale',
                'Import finished, but the editor moved on. The imported design was not opened.'
              ),
              'warning'
            );
          }
          return;
        }
        const data = await res.json().catch(() => null);
        store.getState().loadDesign(data.doc, data.id, data.name, null, null, {
          folder: data.folder,
          updatedAt: data.updatedAt,
          isUserNamed: data.isUserNamed,
        });
        onImportSuccess(data.id);
        toaster.show(translate('designer_import_success', 'Design imported'), 'success');
        onDone();
      } catch (err) {
        toaster.show(
          (err as Error)?.message || translate('designer_import_failed', 'Failed to import the design file'),
          'warning'
        );
      } finally {
        // A newer selection owns the pending state; an older response must not
        // re-enable the import button while that one is still running.
        if (importSequenceRef.current === importSequence) setImporting(false);
      }
    },
    [fetchFn, store, onImportSuccess, onDone, toaster, translate]
  );

  return (
    <div className="absolute inset-0 z-400 flex items-center justify-center bg-black/60 p-4">
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-2xl lg:max-w-4xl 2xl:max-w-5xl max-h-[88vh] overflow-y-auto rounded-2xl border border-studioBorder bg-newBgColorInner shadow-2xl"
      >
        {step === 'home' && (
          <div className="p-6">
            <h2 className="text-[20px] font-bold text-textColor mb-1">{translate('designer_start_a_design_title', 'Start a design')}</h2>
            <p className="text-[13px] text-newTableText mb-5">
              {translate('designer_start_dialog_subtitle', 'Create a new design or open an existing one.')}
            </p>

            <div
              data-tour="designer-start-new"
              className="grid grid-cols-2 lg:grid-cols-3 gap-3 mb-6"
            >
              <button
                onClick={() => startNew('image')}
                className="flex flex-col items-start gap-1 p-4 rounded-xl border border-studioBorder hover:border-designerAccent hover:bg-designerAccent/5 transition-colors text-left"
              >
                <span className="text-[22px]">🖼️</span>
                <span className="text-[14px] font-semibold text-textColor">{translate('designer_new_photo', 'New Photo')}</span>
                <span className="text-[11px] text-newTableText">{translate('designer_new_photo_description', 'Image design, one or more formats')}</span>
              </button>
              <button
                onClick={() => startNew('video')}
                className="flex flex-col items-start gap-1 p-4 rounded-xl border border-studioBorder hover:border-designerAccent hover:bg-designerAccent/5 transition-colors text-left"
              >
                <span className="text-[22px]">🎬</span>
                <span className="text-[14px] font-semibold text-textColor">{translate('designer_new_video', 'New Video')}</span>
                <span className="text-[11px] text-newTableText">{translate('designer_new_video_description', 'Video design with a timeline')}</span>
              </button>
              <button
                onClick={() => {
                  intentSequenceRef.current += 1;
                  setTab('my-designs');
                  setStep('bulk');
                }}
                className="flex flex-col items-start gap-1 p-4 rounded-xl border border-studioBorder hover:border-designerAccent hover:bg-designerAccent/5 transition-colors text-left"
              >
                <span className="text-[22px]">📊</span>
                <span className="text-[14px] font-semibold text-textColor">{translate('designer_bulk_title', 'Bulk Create')}</span>
                <span className="text-[11px] text-newTableText">{translate('designer_bulk_card_description', 'Turn a spreadsheet into editable design variations')}</span>
              </button>
              <button
                data-tour="designer-start-import"
                onClick={() => importInputRef.current?.click()}
                disabled={importing}
                className="flex flex-col items-start gap-1 p-4 rounded-xl border border-studioBorder hover:border-designerAccent hover:bg-designerAccent/5 transition-colors text-left disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <span className="text-[22px]">📥</span>
                <span className="text-[14px] font-semibold text-textColor">{translate('designer_import_pdesign', 'Import .pdesign')}</span>
                <span className="text-[11px] text-newTableText">{translate('designer_import_pdesign_description', 'Open a .pdesign or .json design file')}</span>
              </button>
              <input
                ref={importInputRef}
                type="file"
                accept=".pdesign,.json,application/zip,application/json"
                className="hidden"
                aria-hidden="true"
                onChange={importDesignFile}
              />
            </div>

            <div className="flex border-b border-studioBorder mb-3">
              {(['my-designs', 'templates'] as const).map((t) => (
                <button
                  data-tour={t === 'my-designs' ? 'designer-start-recent' : 'designer-start-templates'}
                  key={t}
                  onClick={() => setTab(t)}
                  className={`px-3 py-2 text-[13px] font-medium transition-colors ${
                    tab === t
                      ? 'text-btnPrimaryAccent border-b-2 border-designerAccent'
                      : 'text-newTableText hover:text-textColor'
                  }`}
                >
                  {t === 'my-designs' ? translate('designer_recent_designs', 'Recent Designs') : translate('designer_templates', 'Templates')}
                </button>
              ))}
            </div>
            <div>
              {tab === 'my-designs' ? (
                <MyDesignsPanel onOpen={openDesign} initialBatchId={initialBatchId} />
              ) : (
                <TemplatesPanel store={store} onClose={onDone} showSaveCurrent={false} />
              )}
            </div>
          </div>
        )}

        {step === 'bulk' && (
          <div className="p-6">
            <div className="flex items-center justify-between gap-3 mb-1">
              <h2 className="text-[20px] font-bold text-textColor">{translate('designer_bulk_title', 'Bulk Create')}</h2>
              <button
                onClick={() => setStep('home')}
                className="text-[13px] text-newTableText hover:text-textColor transition-colors"
              >
                {translate('designer_back_arrow', 'Back')}
              </button>
            </div>
            <p className="text-[13px] text-newTableText mb-5">
              {translate('designer_bulk_choose_source', 'Choose an image design or template to use as the source.')}
            </p>
            <div className="flex border-b border-studioBorder mb-3">
              {(['my-designs', 'templates'] as const).map((sourceTab) => (
                <button
                  key={sourceTab}
                  onClick={() => setTab(sourceTab)}
                  className={`px-3 py-2 text-[13px] font-medium transition-colors ${
                    tab === sourceTab
                      ? 'text-btnPrimaryAccent border-b-2 border-designerAccent'
                      : 'text-newTableText hover:text-textColor'
                  }`}
                >
                  {sourceTab === 'my-designs' ? translate('designer_recent_designs', 'Recent Designs') : translate('designer_templates', 'Templates')}
                </button>
              ))}
            </div>
            {tab === 'my-designs' ? (
              <MyDesignsPanel onOpen={openBulkDesign} imageOnly />
            ) : (
              <TemplatesPanel
                store={store}
                onClose={onDone}
                onBulkCreate={openBulkTemplate}
                showSaveCurrent={false}
              />
            )}
          </div>
        )}

        {step === 'formats' && (
          <div className="p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-[18px] font-bold text-textColor">
                {mode === 'video'
                  ? translate('designer_choose_a_video_format', 'Choose a video format')
                  : translate('designer_choose_formats', 'Choose formats')}
              </h2>
              <button
                onClick={() => setStep('home')}
                className="text-[13px] text-newTableText hover:text-textColor transition-colors"
              >
                {translate('designer_back_arrow', 'Back')}
              </button>
            </div>
            <p className="text-[12px] text-newTableText mb-4">
              {mode === 'video'
                ? translate('designer_pick_one_format_for_video', 'Pick one format for your video.')
                : translate('designer_pick_one_or_more_formats', 'Pick one or more — each becomes a linked output tab. (min 1)')}
            </p>

            <div className="overflow-y-auto max-h-[46vh] -mx-1 px-1 py-1">
              <div className="grid grid-cols-3 xs:grid-cols-2 gap-2.5">
                {presets.map((p) => {
                  const active = selected.includes(p.id);
                  return (
                    <button
                      key={p.id}
                      data-format-id={p.id}
                      onClick={() => toggle(p.id)}
                      aria-pressed={active}
                      title={`${p.name} · ${p.width} × ${p.height}`}
                      className={`group relative flex flex-col items-center gap-2 px-2 py-3 rounded-xl border transition-all focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent ${
                        active
                          ? 'border-designerAccent ring-1 ring-designerAccent bg-designerAccent/10'
                          : 'border-studioBorder hover:border-designerAccent/60 hover:bg-studioBorder/5'
                      }`}
                    >
                      {active && (
                        <span className="absolute top-1.5 right-1.5 z-10 w-[16px] h-[16px] rounded-full bg-designerAccent text-white text-[10px] flex items-center justify-center shadow-sm">
                          ✓
                        </span>
                      )}
                      <div className="w-[44px] h-[44px] rounded-xl bg-newBgColor border border-studioBorder flex items-center justify-center overflow-hidden">
                        <FormatIcon provider={p.provider} width={p.width} height={p.height} />
                      </div>
                      <span className="text-[11.5px] font-medium text-textColor text-center leading-tight line-clamp-2">
                        {p.name}
                      </span>
                      <span className="text-[10px] text-textColor/45 tabular-nums leading-none">
                        {p.width} × {p.height}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 mt-4 pt-3 border-t border-studioBorder">
              <button
                onClick={() => setStep('custom')}
                className="text-[13px] text-btnPrimaryAccent hover:underline"
              >
                {translate('designer_custom_size_ellipsis', 'Custom size…')}
              </button>
              <button
                onClick={createFromFormats}
                disabled={selected.length === 0}
                className="px-5 py-2.5 rounded-lg text-[14px] font-medium bg-designerAccent text-white hover:bg-designerAccent/80 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                {translate('designer_create', 'Create')}{selected.length ? ` (${selected.length})` : ''}
              </button>
            </div>
          </div>
        )}

        {step === 'custom' && (
          <div className="p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-[18px] font-bold text-textColor">{translate('designer_custom_size_title', 'Custom size')}</h2>
              <button
                onClick={() => setStep('formats')}
                className="text-[13px] text-newTableText hover:text-textColor transition-colors"
              >
                {translate('designer_back_arrow', 'Back')}
              </button>
            </div>
            <div className="flex items-center gap-2 mb-5">
              <input
                type="number"
                value={cw}
                onChange={(e) => setCw(e.target.value)}
                placeholder={translate('designer_width_short', 'W')}
                className="w-full h-[40px] rounded-lg border border-studioBorder bg-newBgColor px-3 text-[14px] text-textColor text-center outline-hidden focus:border-designerAccent"
              />
              <span className="text-textColor/40">×</span>
              <input
                type="number"
                value={ch}
                onChange={(e) => setCh(e.target.value)}
                placeholder={translate('designer_height_short', 'H')}
                className="w-full h-[40px] rounded-lg border border-studioBorder bg-newBgColor px-3 text-[14px] text-textColor text-center outline-hidden focus:border-designerAccent"
              />
            </div>
            <div className="flex justify-end">
              <button
                onClick={createCustom}
                className="px-5 py-2.5 rounded-lg text-[14px] font-medium bg-designerAccent text-white hover:bg-designerAccent/80 transition-colors"
              >
                {mode === 'video' ? translate('designer_create_video', 'Create video') : translate('designer_create_design', 'Create design')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
