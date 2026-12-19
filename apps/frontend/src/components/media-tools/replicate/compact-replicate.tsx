'use client';

import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { MEDIA_SETUP_HREF } from '@postmill-ai/frontend/components/layout/use-media-tools-status';
import { AI_SETUP_HREF } from '@postmill-ai/frontend/components/layout/use-ai-active';
import { readErrorMessage } from '@postmill-ai/frontend/components/media-tools/designer/read-error-message';
import { presentJobError } from '@postmill-ai/frontend/components/ai/provider-error';
import { useReplicateStore, type CategoryDefinition } from './replicate.store';
import { ModelPicker } from './model-picker';
import { DynamicForm } from './dynamic-form';
import { classifySchema, type InputSchema } from './field-classification';
import { missingRequiredFields } from './use-generate';
import { sanitizeModelInput } from './sanitize-input';
import { hasVeoReferenceImages, validateModelInput } from './model-policy';
import { replicateCharacterReferences, type CharacterReference } from '../designer/character-references';
import {
  AI_BUDGET_EXCEEDED_FALLBACK,
  AI_BUDGET_EXCEEDED_KEY,
  isBudgetExceededBody,
} from '../budget-error';
import type { CompactOperation, CompactStudioResult } from '../studio-kit/compact-registry';
import type { GeneratedMediaMetadata } from '../studio-kit/types';

// Compact, chrome-less embed of the Replicate studio for the Designer's
// generate dialogs: category (filtered to the dialog's medium), ModelPicker,
// DynamicForm and inline progress. The dialog's prompt box drives the schema's
// prompt field; the finished asset is handed back through onGenerated.

// The run's API operation comes from the selected CATEGORY, not the hosting
// dialog's medium. The audio dialog's Speech to Text category is a sync `stt`
// run; posting the dialog medium (`audio`) to /run/sync is rejected with 400
// (KAN-1716). Every other category runs as its medium (image/video/audio).
function operationForCategory(category: CategoryDefinition): 'image' | 'stt' | 'video' | 'audio' {
  return category.key === 'stt' ? 'stt' : category.medium;
}

function useReplicateStatus() {
  const fetch = useFetch();
  return useSWR('replicate-status', async () => {
    const res = await fetch('/media/replicate/status');
    return (await res.json()) as { configured: boolean };
  });
}

function useReplicateCategories() {
  const fetch = useFetch();
  return useSWR('replicate-categories', async () => {
    const res = await fetch('/media/replicate/categories');
    return (await res.json()) as CategoryDefinition[];
  });
}

function useReplicateJobPoll(jobId: string | null) {
  const fetch = useFetch();
  return useSWR(
    jobId ? `replicate-job-${jobId}` : null,
    async () => {
      const res = await fetch(`/media/replicate/jobs/${jobId}`);
      return (await res.json()) as {
        status: string;
        result: {
          kind: string;
          urls: string[];
          text?: string;
          segments?: Array<{ text: string; start?: number; end?: number }>;
          fileId?: string | null;
          fileType?: string | null;
          metadata?: GeneratedMediaMetadata | null;
        } | null;
        error: string | null;
        errorCode?: string | null;
      };
    },
    { refreshInterval: 6000 }
  );
}

export const CompactReplicate: FC<{
  operation: CompactOperation;
  prompt: string;
  /**
   * The hosting Designer canvas's aspect ratio (e.g. '16:9'), pre-computed by
   * the dialog from the output dimensions. Seeded into the model's
   * `aspect_ratio` field when the schema has one that accepts it — never
   * overriding a value the user picked in Advanced settings.
   */
  aspectRatio?: string;
  characterReferences?: CharacterReference[];
  onGenerated: (result: CompactStudioResult) => void;
  onError?: (message: string) => void;
  submitDisabled?: boolean;
}> = ({ operation, prompt, aspectRatio, characterReferences, onGenerated, onError, submitDisabled = false }) => {
  const t = useT();
  const fetch = useFetch();
  const { data: status } = useReplicateStatus();
  const { data: categories } = useReplicateCategories();

  const selectedCategory = useReplicateStore((s) => s.selectedCategory);
  const selectedModel = useReplicateStore((s) => s.selectedModel);
  const formInput = useReplicateStore((s) => s.formInput);
  const setCategory = useReplicateStore((s) => s.setCategory);
  const updateFormField = useReplicateStore((s) => s.updateFormField);
  const setCanvasAspectRatio = useReplicateStore((s) => s.setCanvasAspectRatio);
  const resetStore = useReplicateStore((s) => s.reset);

  // Publish the canvas aspect to the store so defaultsFromSchema seeds it into
  // `aspect_ratio` when a model is picked AFTER this dialog mounted.
  useEffect(() => {
    setCanvasAspectRatio(aspectRatio ?? null);
  }, [aspectRatio, setCanvasAspectRatio]);

  // The zustand store is a module-global singleton shared with the full-page
  // studio (ModelPicker / DynamicForm read it directly) — leave it clean on
  // the way out, mirroring the full studio, so no state bleeds across pages.
  useEffect(() => () => resetStore(), [resetStore]);

  const eligible = useMemo(
    () => (categories ?? []).filter((c) => c.medium === operation && c.execution !== 'local'),
    [categories, operation]
  );
  const categoryDef = eligible.find((c) => c.key === selectedCategory);

  const [starting, setStarting] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Synchronous STT runs resolve to a transcript, not a media URL — show it
  // inline (the hosting dialog only knows how to land audio/video artifacts).
  const [transcript, setTranscript] = useState<string | null>(null);
  // Identifies the current run so a late response from a superseded run can
  // never write its result over a newer selection (KAN-1716 review).
  const runTokenRef = useRef(0);
  const handledJobRef = useRef<string | null>(null);
  // Captures the selection that started a polled job so its completion can be
  // ignored if the shared store selection changes while it is pending.
  const pendingJobRef = useRef<{
    jobId: string;
    runToken: number;
    category: string;
    modelId: string;
  } | null>(null);
  const isCurrentJobSelection = useCallback((jobIdToCheck: string) => {
    const pending = pendingJobRef.current;
    if (!pending || pending.jobId !== jobIdToCheck) return false;
    const current = useReplicateStore.getState();
    return (
      runTokenRef.current === pending.runToken &&
      current.selectedCategory === pending.category &&
      current.selectedModel?.id === pending.modelId
    );
  }, []);
  const [budgetExceeded, setBudgetExceeded] = useState(false);
  const fail = useCallback(
    (message: string, budget = false) => {
      setBudgetExceeded(budget);
      setError(message);
      onError?.(message);
    },
    [onError]
  );

  // A transcript belongs to one model/category run — clear it when either
  // changes so a stale result can't be mistaken for the current selection.
  // A pending job started for the old selection is cancelled/ignored too.
  useEffect(() => {
    setTranscript(null);
    const pending = pendingJobRef.current;
    if (
      pending &&
      (pending.category !== selectedCategory || pending.modelId !== selectedModel?.id)
    ) {
      pendingJobRef.current = null;
      handledJobRef.current = pending.jobId;
      setJobId((current) => (current === pending.jobId ? null : current));
    }
  }, [selectedCategory, selectedModel?.id]);

  const schema = selectedModel?.inputSchema as InputSchema | null | undefined;
  const sharedReferences = useMemo(
    () => replicateCharacterReferences(selectedModel?.id, characterReferences),
    [selectedModel?.id, characterReferences]
  );
  const effectiveFormInput = useMemo(
    () => sharedReferences ? { ...formInput, reference_images: sharedReferences } : formInput,
    [formInput, sharedReferences]
  );

  // The dialog owns the prompt box: hide ALL prompt-role fields from the
  // DynamicForm (they're driven, not user-edited here), but inject the prop
  // value into the FIRST one in primary order only — a riffusion-style
  // `prompt_b` keeps its schema default.
  const promptFields = useMemo(
    () =>
      classifySchema(schema, new Set(['mask'])).primary.filter((f) => f.role === 'prompt'),
    [schema]
  );
  const primaryPromptField = promptFields[0]?.name;
  const hiddenFields = useMemo(() => {
    const fields = new Set(promptFields.map((f) => f.name));
    if (sharedReferences) fields.add('reference_images');
    return fields;
  }, [promptFields, sharedReferences]);
  const syncedReferencesRef = useRef(false);
  useEffect(() => {
    if (sharedReferences) {
      updateFormField('reference_images', sharedReferences);
      syncedReferencesRef.current = true;
    } else if (syncedReferencesRef.current) {
      updateFormField('reference_images', undefined);
      syncedReferencesRef.current = false;
    }
  }, [sharedReferences, updateFormField]);
  useEffect(() => {
    if (primaryPromptField) updateFormField(primaryPromptField, prompt);
  }, [primaryPromptField, prompt, updateFormField]);

  // Seed the canvas aspect into `aspect_ratio` when the model's schema has —
  // and accepts — the field. Guarded so it fires only while the field is
  // untouched (unset, at the schema default, or at our own previous seed): an
  // explicit Advanced-settings pick is never overridden.
  const seededAspectRef = useRef<{ modelId: string; value: string } | null>(null);
  useEffect(() => {
    if (!aspectRatio || !selectedModel) return;
    if (selectedModel.id === 'google/veo-3.1' && hasVeoReferenceImages(effectiveFormInput)) return;
    const aspectField = schema?.properties?.['aspect_ratio'];
    if (!aspectField) return;
    const enumValues = Array.isArray(aspectField.enum) ? aspectField.enum : undefined;
    if (enumValues && !enumValues.includes(aspectRatio)) return;
    const current = (effectiveFormInput as Record<string, unknown>)['aspect_ratio'];
    const previousSeed =
      seededAspectRef.current?.modelId === selectedModel.id
        ? seededAspectRef.current.value
        : undefined;
    const untouched =
      current === undefined || current === aspectField.default || current === previousSeed;
    if (!untouched || current === aspectRatio) return;
    updateFormField('aspect_ratio', aspectRatio);
    seededAspectRef.current = { modelId: selectedModel.id, value: aspectRatio };
  }, [aspectRatio, selectedModel, schema, effectiveFormInput, updateFormField]);

  const missing = useMemo(() => {
    const merged = { ...effectiveFormInput };
    if (primaryPromptField) merged[primaryPromptField] = prompt;
    return selectedModel ? missingRequiredFields(schema, merged) : [];
  }, [selectedModel, schema, effectiveFormInput, primaryPromptField, prompt]);

  // Async runs poll the shared job endpoint to completion.
  const { data: jobData } = useReplicateJobPoll(jobId);
  useEffect(() => {
    if (!jobId) return;
    // Bound the poll: without it a wedged job spins the dialog forever. 20 min
    // is deliberate — the designer timeline's landOrPoll caps at the same
    // 20 min (400×3s), and seedance/veo can legitimately take 10-15 min. On
    // timeout the job may still finish server-side (it already lands in Files
    // when it does), so say so instead of reporting a failure.
    const guard = window.setTimeout(() => {
      handledJobRef.current = jobId;
      setJobId(null);
      fail(
        t(
          'compact_replicate_generation_timeout',
          'Generation is taking longer than expected — the job may still finish. Check the media library or jobs list shortly.'
        )
      );
    }, 20 * 60 * 1000);
    return () => window.clearTimeout(guard);
  }, [jobId, fail, t]);
  useEffect(() => {
    if (!jobId || !jobData || handledJobRef.current === jobId) return;
    if (jobData.status === 'completed') {
      const result = jobData.result;
      const isTextResult =
        !!result &&
        (result.kind === 'text' || typeof result.text === 'string');
      handledJobRef.current = jobId;
      setJobId(null);
      if (!isCurrentJobSelection(jobId)) return;
      if (
        jobData.errorCode === 'transcript_unavailable' ||
        jobData.error ||
        (isTextResult && typeof result?.text !== 'string')
      ) {
        // A missing/unreadable transcript must not render as an empty one
        // ("No speech was detected"); surface the failure with a retry path.
        fail(
          jobData.errorCode === 'transcript_unavailable'
            ? t(
                'transcript_unavailable',
                'Transcript could not be loaded. Please try again.'
              )
            : jobData.error
              ? presentJobError(t, jobData.error).message
              : t(
                  'transcript_unavailable',
                  'Transcript could not be loaded. Please try again.'
                )
        );
        return;
      }
      if (isTextResult) {
        // A slow STT run completes asynchronously with inline transcript text.
        // An empty string is a genuine empty transcript and renders as such.
        setTranscript(result!.text!);
        return;
      }
      if (result?.urls?.[0]) {
        onGenerated({
          operation,
          artifactUrl: result.urls[0],
          fileId: result.fileId ?? '',
          fileType: result.fileType,
          metadata: result.metadata,
        });
      }
    } else if (jobData.status === 'failed') {
      handledJobRef.current = jobId;
      setJobId(null);
      if (!isCurrentJobSelection(jobId)) return;
      fail(presentJobError(t, jobData.error).message);
    }
  }, [jobData, jobId, operation, onGenerated, fail, t, isCurrentJobSelection]);

  const onGenerate = useCallback(async () => {
    if (submitDisabled || !selectedModel || !categoryDef) return;
    const raw = { ...effectiveFormInput };
    if (primaryPromptField) raw[primaryPromptField] = prompt;
    const absent = missingRequiredFields(schema, raw);
    if (absent.length > 0) {
      fail(
        t('missing_required_fields_note', 'Missing required fields: {{fields}}', {
          fields: absent.join(', '),
        })
      );
      return;
    }
    const validationError = validateModelInput(selectedModel.id, raw);
    if (validationError) {
      fail(validationError);
      return;
    }
    // Unset optional controls are never sent (a present-but-empty optional
    // counts as SET server-side — kling's `end_image requires mode 'pro'`).
    const input = sanitizeModelInput(raw, schema);
    const endpoint = categoryDef.execution === 'sync' ? '/run/sync' : '/run/async';
    const runToken = ++runTokenRef.current;
    const startedCategory = categoryDef.key;
    const startedModelId = selectedModel.id;
    setStarting(true);
    setError(null);
    setTranscript(null);
    setBudgetExceeded(false);
    try {
      const res = await fetch(`/media/replicate${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: selectedModel.id,
          input,
          operation: operationForCategory(categoryDef),
          folderId: null,
        }),
      });
      if (runTokenRef.current !== runToken) return;
      if (!res.ok) {
        // Budget refusals reuse the 429 status: show the translated budget copy
        // and a Settings → AI link instead of the raw error code.
        const body = await res.clone().json().catch(() => null);
        if (res.status === 429 && isBudgetExceededBody(body)) {
          fail(t(AI_BUDGET_EXCEEDED_KEY, AI_BUDGET_EXCEEDED_FALLBACK), true);
          return;
        }
        throw new Error(await readErrorMessage(res, t('generation_failed', 'Generation failed')));
      }
      const data = await res.json();
      if (data.status === 'succeeded') {
        // STT returns `kind: 'text'` with no artifact URL. Render the transcript
        // inline instead of trying to persist it or hand it to the host dialog.
        if (data.kind === 'text' || typeof data.text === 'string') {
          // The panel clears the transcript when the selection changes, so a
          // response that lands after that change belongs to the previous
          // category/model — never paint it under the new selection.
          const current = useReplicateStore.getState();
          if (
            runTokenRef.current === runToken &&
            current.selectedCategory === startedCategory &&
            current.selectedModel?.id === startedModelId
          ) {
            setTranscript(typeof data.text === 'string' ? data.text : '');
          }
          return;
        }
        const url = (data.urls || [])[0] as string | undefined;
        if (!url) throw new Error(t('generation_failed', 'Generation failed'));
        // Sync runs resolve to a transient provider URL — persist it to Files
        // before handing the asset to the dialog.
        const save = await fetch('/media/replicate/save-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url, name: `replicate-${Date.now()}` }),
        });
        if (runTokenRef.current !== runToken) return;
        if (!save.ok) {
          throw new Error(await readErrorMessage(save, t('failed_to_save_to_files', 'Failed to save to Files')));
        }
        const saved = (await save.json()) as {
          id?: string;
          path?: string;
          fileType?: string | null;
          metadata?: GeneratedMediaMetadata | null;
        };
        onGenerated({
          operation,
          artifactUrl: saved.path || url,
          fileId: saved.id || '',
          fileType: saved.fileType ?? data.fileType ?? data.kind,
          metadata: saved.metadata ?? data.metadata,
        });
      } else if (data.jobId) {
        // Async (or a sync run that timed out server-side): poll to completion.
        pendingJobRef.current = {
          jobId: data.jobId,
          runToken,
          category: startedCategory,
          modelId: startedModelId,
        };
        setJobId(data.jobId);
      } else {
        throw new Error(presentJobError(t, data.error).message);
      }
    } catch (err) {
      // A superseded run must not surface its error under the new selection.
      if (runTokenRef.current !== runToken) return;
      fail((err as Error)?.message || t('generation_failed', 'Generation failed'));
    } finally {
      if (runTokenRef.current === runToken) setStarting(false);
    }
  }, [submitDisabled, selectedModel, categoryDef, effectiveFormInput, primaryPromptField, prompt, schema, fetch, operation, onGenerated, fail, t]);

  if (!status) {
    return (
      <div className="flex items-center justify-center py-6">
        <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-designerAccent" />
      </div>
    );
  }

  if (!status.configured) {
    return (
      <div className="rounded-[8px] border border-studioBorder bg-newBgColor/40 p-[12px] text-[12px] text-newTextColor/70">
        {t(
          'compact_studio_not_configured',
          "{{title}} isn't configured — add your credentials to generate with it here.",
          { title: 'Replicate' }
        )}{' '}
        <a href={MEDIA_SETUP_HREF} className="text-btnPrimaryAccent underline">
          {t('studio_configure_provider', 'Configure {{title}}', { title: 'Replicate' })}
        </a>
      </div>
    );
  }

  const busy = starting || !!jobId;

  return (
    <div className="flex flex-col gap-[12px]">
      <div>
        <label
          htmlFor="compact-replicate-category"
          className="block text-xs uppercase tracking-wider text-newTextColor/70 mb-1.5"
        >
          {t('category_label', 'Category')}
        </label>
        <select
          id="compact-replicate-category"
          value={categoryDef?.key ?? ''}
          onChange={(e) => setCategory(e.target.value || null)}
          disabled={busy}
          className="w-full px-3 py-2.5 rounded-lg border border-studioBorder bg-newBgColorInner text-textColor text-sm focus:outline-hidden focus:border-designerAccent disabled:opacity-60"
        >
          <option value="">{t('select_a_tool', 'Select a tool…')}</option>
          {eligible.map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
            </option>
          ))}
        </select>
      </div>

      {categoryDef && <ModelPicker categoryKey={categoryDef.key} disabled={busy} />}
      {selectedModel && !!characterReferences?.length && !sharedReferences && (
        <p className="text-[11px] text-newTextColor/60" role="note">
          {t('designer_character_references_model_not_used', 'This provider or model does not use saved character references. Use MiniMax Subject Reference, Replicate Veo 3.1, or ElevenLabs Veo 3.1 to use them.')}
        </p>
      )}
      {categoryDef && selectedModel && <DynamicForm hiddenFields={hiddenFields} />}

      {selectedModel && !primaryPromptField && (
        <p className="text-[11px] text-amber-600">
          {t(
            'compact_replicate_no_prompt_field',
            'This model has no prompt field — the dialog prompt is ignored.'
          )}
        </p>
      )}

      {selectedModel && missing.length > 0 && (
        <p className="text-[11px] text-newTextColor/65">
          {t('required_fields_list', 'Required: {{fields}}', { fields: missing.join(', ') })}
        </p>
      )}

      <div className="flex items-center gap-[10px]">
        <Button
          onClick={onGenerate}
          disabled={submitDisabled || !selectedModel || missing.length > 0}
          loading={busy}
          className="h-[36px] text-[13px]"
        >
          {busy ? t('generating_ellipsis', 'Generating…') : t('generate', 'Generate')}
        </Button>
        {jobId && (
          <span className="text-[11px] text-newTextColor/65">
            {t('compact_studio_in_progress', 'Rendering — this can take a few minutes.')}
          </span>
        )}
      </div>

      {transcript !== null && (
        <div
          className="rounded-lg border border-studioBorder bg-newBgColorInner p-3"
          aria-live="polite"
        >
          <div className="text-xs uppercase tracking-wider text-newTextColor/70 mb-1.5">
            {t('transcript_label', 'Transcript')}
          </div>
          <p className="text-sm text-textColor whitespace-pre-wrap max-h-[30vh] overflow-y-auto">
            {transcript || t('transcript_empty', 'No speech was detected.')}
          </p>
        </div>
      )}

      {error && (
        <div role="alert" className="text-[12px] text-dangerText">
          {error}
          {budgetExceeded && (
            <>
              {' '}
              <a href={AI_SETUP_HREF} className="underline">
                {t('provider_error_open_settings', 'Open settings')}
              </a>
            </>
          )}
        </div>
      )}
    </div>
  );
};
