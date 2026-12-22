'use client';

import React, { FC, useCallback, useState } from 'react';
import { useMediaDirectory } from '@postmill-ai/react/helpers/use.media.directory';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import type { StudioJob } from './types';
import { openInDesigner } from '@postmill-ai/frontend/components/media-tools/open-in-designer';
import { JobErrorText } from '@postmill-ai/frontend/components/media-tools/job-error';
import { promoteQueueArtifact } from '@postmill-ai/frontend/components/media-tools/promote-queue-artifact';

// Status/operation display text is resolved at render via `t()` (data-module pattern):
// className stays here, the label is keyed off the stable status/operation id.
type StatusMeta = { labelKey: string; label: string; className: string };

const STATUS_META: Record<StudioJob['status'], StatusMeta> = {
  pending: { labelKey: 'render_status_queued', label: 'Queued', className: 'text-amber-600 bg-amber-500/10' },
  processing: { labelKey: 'render_status_rendering', label: 'Rendering', className: 'text-amber-600 bg-amber-500/10' },
  completed: { labelKey: 'render_status_ready', label: 'Ready', className: 'text-(--positive,#32d583) bg-green-500/10' },
  failed: { labelKey: 'render_status_failed', label: 'Failed', className: 'text-red-700 dark:text-red-400 bg-red-500/10' },
  expired: { labelKey: 'render_status_expired', label: 'Expired', className: 'text-newTableText bg-newTableBorder' },
};

// A job written by a path this UI doesn't know about must still render. The
// backend normalises 'done' → 'completed', but nothing stops a new writer from
// inventing another word, and an undefined lookup here white-screens the studio.
const statusMeta = (status: string): StatusMeta =>
  STATUS_META[status as StudioJob['status']] ?? {
    labelKey: `render_status_${status}`,
    label: status,
    className: 'text-newTableText bg-newTableBorder',
  };

type PreviewKind = 'image' | 'video' | 'audio' | 'file';

const EXTENSION_KIND: Record<string, PreviewKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', avif: 'image', svg: 'image',
  mp4: 'video', webm: 'video', mov: 'video', m4v: 'video',
  mp3: 'audio', wav: 'audio', m4a: 'audio', ogg: 'audio', aac: 'audio', flac: 'audio',
};
const VIDEO_OPERATIONS = new Set(['video', 'avatar', 'video-upscale', 'video-bg']);
const AUDIO_OPERATIONS = new Set(['audio', 'tts', 'voiceover-recording']);
const IMAGE_OPERATIONS = new Set([
  'image', 'bg-remove', 'upscale', 'inpaint', 'outpaint', 'generate_image', 'slide',
]);

/**
 * Pick the inline preview for a finished job: the content-classified File type
 * first, then the artifact's extension, then the requested operation. Anything
 * else (a design-export .zip, a document) is a download, never a <video> —
 * the old video default rendered every zip and remote PNG as a broken 0:00
 * player.
 */
export const previewKindFor = (
  job: Pick<StudioJob, 'fileType' | 'operation'>,
  url: string | null
): PreviewKind => {
  if (job.fileType === 'image' || job.fileType === 'video' || job.fileType === 'audio') {
    return job.fileType;
  }
  if (job.fileType) return 'file';
  const extension = url?.split(/[?#]/)[0].split('.').pop()?.toLowerCase() || '';
  if (EXTENSION_KIND[extension]) return EXTENSION_KIND[extension];
  if (VIDEO_OPERATIONS.has(job.operation)) return 'video';
  if (AUDIO_OPERATIONS.has(job.operation)) return 'audio';
  if (IMAGE_OPERATIONS.has(job.operation)) return 'image';
  return 'file';
};

/** A preview whose source no longer loads (an expired provider link) is hidden instead of shown broken. */
const QueuePreview: FC<{ kind: 'image' | 'video'; url: string }> = ({ kind, url }) => {
  const t = useT();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (failedUrl === url) return null;
  return kind === 'image' ? (
    // eslint-disable-next-line @next/next/no-img-element -- external media preview
    <img
      src={url}
      alt=""
      role="presentation"
      onError={() => setFailedUrl(url)}
      className="w-full aspect-video object-cover bg-black"
    />
  ) : (
    <video
      src={url}
      onError={() => setFailedUrl(url)}
      className="w-full aspect-video object-cover bg-black"
      controls
      preload="metadata"
      aria-label={t('generated_video_preview', 'Generated video preview')}
    >
      <track kind="captions" srcLang="en" label="English" />
    </video>
  );
};

const OPERATION_LABEL: Record<string, { labelKey: string; label: string }> = {
  video: { labelKey: 'render_op_video', label: 'Video' },
  avatar: { labelKey: 'render_op_video', label: 'Video' },
  image: { labelKey: 'render_op_image', label: 'Image' },
  audio: { labelKey: 'render_op_audio', label: 'Audio' },
  stt: { labelKey: 'render_op_transcript', label: 'Transcript' },
  'design-bulk-create': { labelKey: 'designer_bulk_title', label: 'Bulk Create' },
};

interface RenderQueueProps {
  jobs: StudioJob[] | undefined;
  isLoading: boolean;
  /** 'rail' is the narrow column beside a studio form; 'grid' fills the /media/queue page. */
  variant?: 'rail' | 'grid';
  /** Job to scroll to and ring, from `/media/queue?job=<id>`. */
  highlightJobId?: string | null;
}

// Shared render-queue used by every studio. The three handoffs are baked in:
// Save (implicit — the job already landed in /files), Edit in Designer, Post to Composer.
export const RenderQueue: FC<RenderQueueProps> = ({
  jobs,
  isLoading,
  variant = 'rail',
  highlightJobId,
}) => {
  const mediaDirectory = useMediaDirectory();
  const modal = useModals();
  const toaster = useToaster();
  const fetch = useFetch();
  const t = useT();

  const openComposer = useCallback(
    async (content: string, image: { id: string; path: string }[]) => {
      const integrationsRes = await fetch('/integrations');
      if (!integrationsRes.ok) {
        toaster.show(t('could_not_load_channels', 'Could not load channels'), 'warning');
        return;
      }
      const integrations = await integrationsRes.json();
      const { Composer } = await import('@postmill-ai/frontend/components/composer/composer');
      modal.openModal({
        fullScreen: true,
        removeLayout: true,
        children: (
          <Composer
            integrations={integrations}
            allIntegrations={integrations}
            onlyValues={[{ content, id: 'new', image }]}
            mutate={() => {}}
            reopenModal={() => {}}
          />
        ),
      });
    },
    [fetch, modal, toaster]
  );

  const promoteJob = useCallback(
    async (job: StudioJob) => {
      if (!job.fileId || !job.queueArtifact) return job;
      try {
        const file = await promoteQueueArtifact(fetch, job.fileId);
        return { ...job, artifactUrl: file.path, fileId: file.id, queueArtifact: false };
      } catch {
        toaster.show(t('could_not_save_artifact', 'Could not save this artifact to Files'), 'warning');
        return null;
      }
    },
    [fetch, toaster, t]
  );

  const post = useCallback(
    async (job: StudioJob) => {
      if (!job.artifactUrl || !job.fileId) {
        toaster.show(t('render_not_ready_to_post', 'This render is not ready to post yet'), 'warning');
        return;
      }
      const promoted = await promoteJob(job);
      if (!promoted?.artifactUrl || !promoted.fileId) return;
      return openComposer('', [{ id: promoted.fileId, path: promoted.artifactUrl }]);
    },
    [openComposer, promoteJob, toaster, t]
  );

  // Transcript (stt) jobs carry text, not a previewable artifact — fetch the stored
  // text on demand for copy / insert-to-composer.
  const fetchTranscript = useCallback(
    async (job: StudioJob): Promise<string | null> => {
      if (!job.artifactUrl) return null;
      try {
        const res = await window.fetch(mediaDirectory.set(job.artifactUrl));
        if (!res.ok) return null;
        return await res.text();
      } catch {
        return null;
      }
    },
    [mediaDirectory]
  );

  const copyTranscript = useCallback(
    async (job: StudioJob) => {
      const text = await fetchTranscript(job);
      if (text == null) {
        toaster.show(t('could_not_load_transcript', 'Could not load transcript'), 'warning');
        return;
      }
      navigator.clipboard.writeText(text).then(
        () => toaster.show(t('transcript_copied', 'Transcript copied'), 'success'),
        () => toaster.show(t('copy_failed', 'Copy failed'), 'warning')
      );
    },
    [fetchTranscript, toaster]
  );

  const insertTranscript = useCallback(
    async (job: StudioJob) => {
      const text = await fetchTranscript(job);
      if (text == null) {
        toaster.show(t('could_not_load_transcript', 'Could not load transcript'), 'warning');
        return;
      }
      await openComposer(text, []);
    },
    [fetchTranscript, openComposer, toaster]
  );

  // /uploads is intentionally public (unguessable names), so the artifact URL
  // itself is the share link — the same URL the Files panel's Copy URL builds.
  const copyLink = useCallback(
    (job: StudioJob) => {
      if (!job.artifactUrl) return;
      navigator.clipboard.writeText(mediaDirectory.set(job.artifactUrl)).then(
        () => toaster.show(t('url_copied_to_clipboard', 'URL copied to clipboard'), 'success'),
        () => toaster.show(t('copy_failed', 'Copy failed'), 'warning')
      );
    },
    [mediaDirectory, toaster, t]
  );

  // A stable callback identity matters here: an inline ref is detached and
  // re-attached on every render, so scrollIntoView would re-fire (smooth
  // scrolling the queue back to this card) on each SWR poll while highlighted.
  // A stable ref runs once, on mount.
  const scrollIntoViewRef = useCallback((el: HTMLDivElement | null) => {
    el?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, []);

  if (!isLoading && (!jobs || jobs.length === 0)) {
    return (
      <div className="text-[12px] text-newTextColor/60 px-[4px] py-[10px]">
        {t('studio_renders_appear_here', 'Your renders will appear here.')}
      </div>
    );
  }

  return (
    <div
      className={
        variant === 'grid'
          ? 'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-[12px] items-start'
          : 'flex flex-col gap-[8px]'
      }
    >
      {(jobs || []).map((job) => {
        const meta = statusMeta(job.status);
        const highlighted = !!highlightJobId && job.id === highlightJobId;
        const isStt = job.operation === 'stt';
        // A synchronous STT row can finish without a stored transcript (e.g. the
        // auto-caption word-timing path). Copy / To composer fetch the document at
        // `artifactUrl`, so offering them on an artifact-less row only produces a
        // "Could not load transcript" warning.
        const hasTranscript = isStt && !!job.artifactUrl;
        const previewUrl = job.artifactUrl ? mediaDirectory.set(job.artifactUrl) : null;
        const previewKind = previewKindFor(job, previewUrl);
        const isAudio = previewKind === 'audio';
        const isFile = previewKind === 'file';
        return (
          <div
            key={job.id}
            id={`media-job-${job.id}`}
            ref={highlighted ? scrollIntoViewRef : undefined}
            className={`rounded-[10px] border bg-newBgColorInner overflow-hidden transition-colors ${
              highlighted
                ? 'border-[#2B5CD3] ring-2 ring-[#2B5CD3]/40'
                : 'border-studioBorder'
            }`}
          >
            {job.status === 'completed' && previewUrl && !isStt &&
              (previewKind === 'image' || previewKind === 'video') && (
                <QueuePreview kind={previewKind} url={previewUrl} />
              )}
            {job.status === 'completed' && previewUrl && isAudio && (
              <audio src={previewUrl} className="w-full" controls preload="metadata" aria-label={t('generated_audio_preview', 'Generated audio preview')}>
                <track kind="captions" srcLang="en" label="English" />
              </audio>
            )}
            <div className="flex items-center justify-between gap-[8px] px-[10px] py-[8px]">
              <div className="min-w-0">
                <div className="text-[12px] text-textColor truncate first-letter:uppercase">
                  {OPERATION_LABEL[job.operation]
                    ? t(OPERATION_LABEL[job.operation].labelKey, OPERATION_LABEL[job.operation].label)
                    : job.operation.replace(/[_-]+/g, ' ')}
                </div>
                {job.status === 'failed' && job.error && (
                  <JobErrorText
                    error={job.error}
                    className="text-[11px] text-red-600 dark:text-red-400 line-clamp-2 break-words"
                  />
                )}
              </div>
              <span className={`shrink-0 text-[10px] font-[600] px-[7px] py-[3px] rounded-full ${meta.className}`}>
                {(job.status === 'pending' || job.status === 'processing') && (
                  <span className="inline-block w-[8px] h-[8px] mr-[5px] rounded-full bg-current animate-pulse align-middle" />
                )}
                {t(meta.labelKey, meta.label)}
              </span>
            </div>
            {job.status === 'completed' && hasTranscript && (
              <div className="flex gap-[6px] px-[10px] pb-[10px]">
                <button
                  type="button"
                  onClick={() => copyTranscript(job)}
                  className="flex-1 px-[10px] py-[7px] rounded-[8px] bg-btnSimple text-textColor text-[12px] hover:bg-boxHover transition-all"
                >
                  {t('copy', 'Copy')}
                </button>
                <button
                  type="button"
                  onClick={() => insertTranscript(job)}
                  className="flex-1 px-[10px] py-[7px] rounded-[8px] bg-[#2B5CD3] text-white text-[12px] font-[500] hover:bg-[#2B5CD3]/80 transition-all"
                >
                  {t('to_composer', 'To composer')}
                </button>
              </div>
            )}
            {job.status === 'completed' && !isStt && isFile && previewUrl && (
              <div className="flex gap-[6px] px-[10px] pb-[10px]">
                <a
                  href={previewUrl}
                  download
                  className="flex-1 px-[10px] py-[7px] rounded-[8px] bg-btnSimple text-textColor text-center text-[12px] hover:bg-boxHover transition-all"
                >
                  {t('download', 'Download')}
                </a>
              </div>
            )}
            {job.status === 'completed' && !isStt && !isFile && (
              <div className="flex gap-[6px] px-[10px] pb-[10px]">
                <button
                  type="button"
                  onClick={async () => {
                    const promoted = await promoteJob(job);
                    if (promoted) openInDesigner(promoted);
                  }}
                  className="flex-1 px-[10px] py-[7px] rounded-[8px] bg-btnSimple text-textColor text-[12px] hover:bg-boxHover transition-all"
                >
                  {t('edit_in_designer', 'Edit in Designer')}
                </button>
                {job.artifactUrl && (
                  <button
                    type="button"
                    onClick={() => copyLink(job)}
                    className="flex-1 px-[10px] py-[7px] rounded-[8px] bg-btnSimple text-textColor text-[12px] hover:bg-boxHover transition-all"
                  >
                    {t('copy_link', 'Copy Link')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => post(job)}
                  className="flex-1 px-[10px] py-[7px] rounded-[8px] bg-[#2B5CD3] text-white text-[12px] font-[500] hover:bg-[#2B5CD3]/80 transition-all"
                >
                  {t('post', 'Post')}
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
