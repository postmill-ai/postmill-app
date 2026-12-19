'use client';

import { useCallback } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useReplicateStore } from './replicate.store';
import { sanitizeModelInput } from './sanitize-input';
import type { InputSchema } from './field-classification';
import { validateModelInput } from './model-policy';
import {
  AI_BUDGET_EXCEEDED_FALLBACK,
  AI_BUDGET_EXCEEDED_KEY,
  isBudgetExceededBody,
} from '../budget-error';

// Category → execution routing (mirrors the backend allowlist execution modes).
const SYNC_CATEGORIES = [
  'text-to-image',
  'image-to-image',
  'background-remove',
  'upscale',
  'inpaint',
  'stt',
];
const ASYNC_CATEGORIES = [
  'restore',
  'text-to-video',
  'image-to-video',
  'video-to-video',
  'video-upscale',
  'video-background',
  'caption',
  'tts',
  'text-to-music',
  'music-to-music',
  'voice-clone',
];
const VIDEO_CATEGORIES = [
  'text-to-video',
  'image-to-video',
  'video-to-video',
  'video-upscale',
  'video-background',
  'caption',
];

export const FOLDER_REQUIRED_CATEGORIES = [...ASYNC_CATEGORIES];

function fieldMissing(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return !obj.fileId && !obj.url;
  }
  return false;
}

export function missingRequiredFields(
  schema: { required?: string[] } | null | undefined,
  input: Record<string, unknown>
): string[] {
  const required = schema?.required || [];
  return required.filter((field) => fieldMissing(input[field]));
}

// Monotonic id of the latest generate attempt. Shared across hook instances so
// an earlier response stays ignored even after the selection returns to the
// same model/category and a newer attempt starts (KAN-2688).
let latestAttempt = 0;

/**
 * Centralised generate flow shared by the controls-column Generate button and the
 * hero-output Retry button. Sync runs resolve inline; async runs return a jobId the
 * result panel polls via `GET /media/replicate/jobs/:id`.
 */
export function useGenerate() {
  const fetch = useFetch();
  const t = useT();

  return useCallback(async () => {
    const store = useReplicateStore.getState();
    const model = store.selectedModel;
    const category = store.selectedCategory;
    if (!model || !category) return;
    const attempt = ++latestAttempt;
    const startedModelId = model.id;
    const isSuperseded = () => {
      if (attempt !== latestAttempt) return true;
      const current = useReplicateStore.getState();
      return (
        current.selectedModel?.id !== startedModelId ||
        current.selectedCategory !== category
      );
    };

    // A new attempt supersedes the previous result/error, including any
    // budget-refusal guidance. Clear before client-side validation so an early
    // return does not leave the old budget link beside a new validation error.
    store.setBudgetExceeded(false);

    const inputSchema = model.inputSchema as { required?: string[] } | undefined;
    const missing = missingRequiredFields(inputSchema, store.formInput);
    if (missing.length > 0) {
      store.setError(
        t('missing_required_fields_note', 'Missing required fields: {{fields}}', {
          fields: missing.join(', '),
        })
      );
      store.setRunState('error');
      return;
    }

    const validationError = validateModelInput(model.id, store.formInput);
    if (validationError) {
      store.setError(validationError);
      store.setRunState('error');
      return;
    }

    store.setRunState('running');
    store.setError(null);
    store.setResult(null);
    // Unset optional controls ('' / null / undefined) are never sent — a
    // present-but-empty optional field counts as SET server-side (kling's
    // `end_image requires mode 'pro'` came from exactly that).
    const input = sanitizeModelInput(
      store.formInput,
      model.inputSchema as InputSchema | null | undefined
    );
    store.setResultMeta({ modelName: model.name, input: { ...input } });

    try {
      let endpoint: string;
      let operation: string;

      if (SYNC_CATEGORIES.includes(category)) {
        endpoint = '/run/sync';
        operation = category === 'stt' ? 'stt' : 'image';
      } else if (ASYNC_CATEGORIES.includes(category)) {
        endpoint = '/run/async';
        operation = category === 'restore'
          ? 'image'
          : VIDEO_CATEGORIES.includes(category)
            ? 'video'
            : 'audio';
      } else {
        throw new Error(t('unknown_category', 'Unknown category'));
      }

      const res = await fetch(`/media/replicate${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: model.id,
          input,
          operation,
          folderId: store.saveFolderId,
        }),
      });

      const data = await res.json().catch(() => ({}));
      // A response that lands after the selection changed belongs to the
      // superseded model/category; never write its result under the new one.
      if (isSuperseded()) return;

      // An org/provider AI-budget refusal is a 429 but not throttling: show the
      // translated budget message (the panel adds a Settings → AI link) instead
      // of the raw `BudgetExceeded` / `org_budget_exceeded` code.
      if (res.status === 429 && isBudgetExceededBody(data)) {
        store.setBudgetExceeded(true);
        store.setError(t(AI_BUDGET_EXCEEDED_KEY, AI_BUDGET_EXCEEDED_FALLBACK));
        store.setRunState('error');
        return;
      }

      if (data.status === 'succeeded') {
        store.setResult(data);
        store.setRunState('success');
        store.addToHistory({ jobId: data.jobId || '', modelId: model.id });
      } else if (data.jobId) {
        // Async or sync-timed-out: keep running, the result panel polls the job.
        // A timed-out STT run resolves to transcript text, not a media URL.
        store.setResult({
          kind: operation === 'stt' ? 'text' : (operation as 'image' | 'video' | 'audio'),
          urls: [],
          jobId: data.jobId,
        });
        store.addToHistory({ jobId: data.jobId, modelId: model.id });
      } else {
        throw new Error(data.error || t('generation_failed', 'Generation failed'));
      }
    } catch (err: any) {
      if (isSuperseded()) return;
      store.setBudgetExceeded(false);
      store.setError(err?.message || t('generation_failed', 'Generation failed'));
      store.setRunState('error');
    }
  }, [fetch, t]);
}
