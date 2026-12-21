'use client';

import { FC, useState } from 'react';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import i18next from 'i18next';
import { useRouter } from 'next/navigation';
import { useMediaJobs, MediaJob } from '../hooks/useMediaJobs';
import { MEDIA_QUEUE_HREF } from '../destinations';
import { dayjsForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import ProviderIcon from '@postmill-ai/frontend/components/shared/provider-icon';
import { ErrorState, TabSkeleton } from '@postmill-ai/frontend/components/analytics/kit/states';
import { OnboardingEmptyState } from '@postmill-ai/frontend/components/ui/onboarding-empty-state';
import { MediaIcon } from '@postmill-ai/frontend/components/ui/icons';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

dayjs.extend(relativeTime);

const statusPill = (status: string) => {
  const base = 'text-[10px] font-semibold px-[6px] py-[2px] rounded-full uppercase';
  switch (status) {
    case 'completed':
      return `${base} bg-(--positive,#32d583)/10 text-(--positive,#32d583)`;
    case 'failed':
      return `${base} bg-(--negative,#f97066)/10 text-(--negative,#f97066)`;
    case 'processing':
      return `${base} bg-amber-500/10 text-amber-800 dark:text-amber-400`;
    default:
      return `${base} bg-newTableBorder text-newTableText`;
  }
};

type TranslateFn = (key: string, fallback: string, vars?: Record<string, unknown>) => string;

const statusLabel = (t: TranslateFn, status: string) => {
  switch (status) {
    case 'completed':
      return t('completed_label', 'completed');
    case 'failed':
      return t('failed_label', 'failed');
    case 'processing':
      return t('processing_label', 'processing');
    case 'pending':
      return t('pending_label', 'pending');
    default:
      return status;
  }
};

type ArtifactKind = 'image' | 'video';

const artifactKind = (job: MediaJob): ArtifactKind | null => {
  if (job.fileType === 'image' || job.fileType === 'video') return job.fileType;
  const url = job.artifactUrl;
  if (!url) return null;
  const lower = url.toLowerCase();
  if (lower.startsWith('data:video')) return 'video';
  if (lower.startsWith('data:image')) return 'image';
  const path = lower.split(/[?#]/)[0];
  if (/\.(mp4|webm|mov|m4v)$/.test(path)) return 'video';
  if (/\.(jpe?g|png|webp|gif)$/.test(path)) return 'image';
  return null;
};

const ArtifactPlaceholder: FC<{ kind: ArtifactKind }> = ({ kind }) => {
  const t = useT();
  const label = kind === 'video'
    ? t('video_artifact', 'Video artifact')
    : t('image_artifact', 'Image artifact');
  return (
    <div
      role="img"
      aria-label={label}
      title={label}
      className="flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-[6px] border border-newTableBorder bg-newBgColorInner text-newTableText"
    >
      {kind === 'video' ? (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="m10 9 5 3-5 3Z" fill="currentColor" stroke="none" />
        </svg>
      ) : (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <circle cx="8.5" cy="8.5" r="1.5" />
          <path d="m21 15-5-5L5 21" />
        </svg>
      )}
    </div>
  );
};

const MediaArtifactThumbnail: FC<{ job: MediaJob }> = ({ job }) => {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const kind = artifactKind(job);
  if (!job.artifactUrl || !kind) return null;
  if (kind === 'video' || failedSrc === job.artifactUrl) {
    return <ArtifactPlaceholder kind={kind} />;
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={job.artifactUrl}
      alt=""
      role="presentation"
      onError={() => setFailedSrc(job.artifactUrl)}
      className="w-[40px] h-[40px] rounded-[6px] object-cover shrink-0"
    />
  );
};

const MediaJobRow: FC<{ job: MediaJob }> = ({ job }) => {
  const router = useRouter();
  const t = useT();
  // The job itself is the destination, not the studio that produced it: the
  // queue is where you can retry it, preview it or post it.
  return (
    <button
      type="button"
      onClick={() => router.push(`${MEDIA_QUEUE_HREF}?job=${job.id}`)}
      className="flex items-center gap-[10px] p-[10px] rounded-[10px] bg-newTableHeader border border-newTableBorder hover:border-newTableText transition-colors text-start w-full"
    >
      <ProviderIcon identifier={job.provider} name={job.provider} size={28} />
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-[8px]">
          {/* Operations are ids like "image_to_video"; show "Image to video". */}
          <span className="text-[12px] font-medium text-textColor first-letter:uppercase">
            {job.operation.replace(/[_-]+/g, ' ')}
          </span>
          <span className={statusPill(job.status)}>{statusLabel(t, job.status)}</span>
        </div>
        <p className="text-[11px] text-newTableText">
          {dayjsForLanguage(job.createdAt, i18next.resolvedLanguage).fromNow()}
        </p>
        {job.error && (
          <p className="text-[11px] text-(--negative,#f97066) truncate">
            {job.error}
          </p>
        )}
      </div>
      <MediaArtifactThumbnail job={job} />
    </button>
  );
};

export const MediaQueueWidget: FC = () => {
  const t = useT();
  const { data, error, isLoading, mutate } = useMediaJobs();

  if (isLoading) return <TabSkeleton variant="list" />;
  if (error && !data) {
    return (
      <ErrorState
        title={t('media_jobs_fetch_failed', 'Failed to load media jobs')}
        onRetry={() => mutate()}
      />
    );
  }
  if (!data?.jobs.length) {
    return (
      <OnboardingEmptyState
        panel
        icon={<MediaIcon />}
        title={t('no_media_jobs_title', 'No media jobs')}
        description={t(
          'no_media_jobs_description',
          'Render jobs from media studios will show here.'
        )}
        topic="media"
      />
    );
  }

  return (
    <div className="flex flex-col gap-[8px]">
      <div className="flex items-center gap-[12px] mb-[4px]">
        <div className="text-[12px] text-newTableText">
          <span className="font-medium text-textColor">{data.counts.pending}</span>{' '}
          {t('pending_label', 'pending')}
        </div>
        <div className="text-[12px] text-newTableText">
          <span className="font-medium text-textColor">{data.counts.processing}</span>{' '}
          {t('processing_label', 'processing')}
        </div>
        {data.counts.failed7d > 0 && (
          <div className="text-[12px] text-(--negative,#f97066)">
            <span className="font-medium">{data.counts.failed7d}</span>{' '}
            {t('failed_label', 'failed')}
          </div>
        )}
      </div>
      {data.jobs.slice(0, 6).map((job) => (
        <MediaJobRow key={job.id} job={job} />
      ))}
    </div>
  );
};
