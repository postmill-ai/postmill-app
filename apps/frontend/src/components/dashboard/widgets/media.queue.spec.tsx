import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import dayjs from 'dayjs';
import 'dayjs/locale/de';
import i18next from 'i18next';

const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('swr', () => ({
  default: () => ({ data: undefined as undefined, error: undefined as undefined, isLoading: true, mutate: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k] ?? ''))
        : fallback,
}));

let mockMediaJobs: any = { data: undefined, isLoading: true, error: undefined, mutate: vi.fn() };
vi.mock('../hooks/useMediaJobs', () => ({
  useMediaJobs: () => mockMediaJobs,
}));
vi.mock('@postmill-ai/frontend/components/ui/onboarding-empty-state', () => ({
  OnboardingEmptyState: ({ title, description }: { title: string; description: string }) => (
    <div data-testid="empty-state"><span>{title}</span><span>{description}</span></div>
  ),
}));

import { MediaQueueWidget } from './media.queue';

const makeJobs = (overrides: Partial<any>[] = []) => ({
  jobs: [
    {
      id: 'job-1',
      provider: 'heygen',
      operation: 'video',
      status: 'completed',
      artifactUrl: 'https://example.com/result.png',
      error: null as null,
      createdAt: new Date(Date.now() - 1000 * 60 * 5).toISOString(),
      ...overrides[0],
    },
    {
      id: 'job-2',
      provider: 'runway',
      operation: 'text-to-video',
      status: 'processing',
      artifactUrl: null,
      error: null,
      createdAt: new Date(Date.now() - 1000 * 60 * 60).toISOString(),
      ...overrides[1],
    },
    {
      id: 'job-3',
      provider: 'pika',
      operation: 'video',
      status: 'failed',
      artifactUrl: null as null,
      error: 'Generation failed',
      createdAt: new Date(Date.now() - 1000 * 60 * 60 * 24).toISOString(),
      ...overrides[2],
    },
  ],
  counts: { pending: 1, processing: 2, failed7d: 3 },
});

describe('MediaQueueWidget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMediaJobs = { data: undefined, isLoading: true, error: undefined, mutate: vi.fn() };
  });

  it('renders a list skeleton while loading', () => {
    render(<MediaQueueWidget />);

    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('renders the empty state when there are no jobs', () => {
    mockMediaJobs = {
      data: { jobs: [], counts: { pending: 0, processing: 0, failed7d: 0 } },
      isLoading: false,
    };
    render(<MediaQueueWidget />);

    expect(screen.getByText('No media jobs')).toBeTruthy();
    expect(screen.getByText('Render jobs from media studios will show here.')).toBeTruthy();
  });

  it('shows a retryable error instead of no media jobs after an initial failure', () => {
    const mutate = vi.fn();
    mockMediaJobs = {
      data: undefined,
      error: new Error('Failed to load media jobs'),
      isLoading: false,
      mutate,
    };
    render(<MediaQueueWidget />);

    expect(screen.queryByTestId('empty-state')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it('renders counts and job rows when data is available', () => {
    mockMediaJobs = { data: makeJobs(), isLoading: false };
    render(<MediaQueueWidget />);

    expect(screen.getByText((_, el) => el?.textContent === '1 pending')).toBeTruthy();
    expect(screen.getByText((_, el) => el?.textContent === '2 processing')).toBeTruthy();
    expect(screen.getByText((_, el) => el?.textContent === '3 failed')).toBeTruthy();

    expect(screen.getByRole('img', { name: 'heygen icon' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'runway icon' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'pika icon' })).toBeTruthy();

    expect(screen.getAllByText('video').length).toBeGreaterThanOrEqual(2);
    // Operation ids read as words: "text-to-video" -> "text to video".
    expect(screen.getByText('text to video')).toBeTruthy();

    expect(screen.getByText('completed')).toBeTruthy();
    expect(screen.getAllByText('processing').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('failed').length).toBeGreaterThanOrEqual(2);

    expect(screen.getByText('Generation failed')).toBeTruthy();
  });

  it('uses theme-aware warning colors for the processing status pill', () => {
    mockMediaJobs = { data: makeJobs(), isLoading: false };
    render(<MediaQueueWidget />);

    const pill = screen
      .getAllByText('processing')
      .find((element) => element.className.includes('rounded-full'))!;
    expect(pill.className).toContain('bg-amber-500/10');
    expect(pill.className).toContain('text-amber-800');
    expect(pill.className).toContain('dark:text-amber-400');
    expect(pill.className).not.toContain('text-(--chart-5');
  });

  it('navigates to that job in the render queue when a row is clicked', () => {
    mockMediaJobs = { data: makeJobs(), isLoading: false };
    render(<MediaQueueWidget />);

    fireEvent.click(screen.getByRole('img', { name: 'heygen icon' }).closest('button')!);
    expect(mockPush).toHaveBeenCalledWith('/media/queue?job=job-1');
  });

  it('does not show the failed count pill when failed7d is zero', () => {
    mockMediaJobs = {
      data: {
        jobs: [
          {
            id: 'job-1',
            provider: 'luma',
            operation: 'image',
            status: 'completed',
            artifactUrl: null,
            error: null,
            createdAt: new Date().toISOString(),
          },
        ],
        counts: { pending: 0, processing: 0, failed7d: 0 },
      },
      isLoading: false,
    };
    render(<MediaQueueWidget />);

    expect(screen.queryByText('0 failed')).toBeNull();
  });

  it.each([
    ['a data-video URL', 'data:video/mp4;base64,AAAA', null],
    ['an MP4 URL with a query string', 'https://example.com/result.mp4?download=1', null],
    ['a video file type', 'https://example.com/download', 'video'],
  ])('shows a typed video placeholder for %s', (_label, artifactUrl, fileType) => {
    mockMediaJobs = {
      data: {
        jobs: [
          {
            id: 'job-1',
            provider: 'd-id',
            operation: 'video',
            status: 'completed',
            artifactUrl,
            fileType,
            error: null,
            createdAt: new Date().toISOString(),
          },
        ],
        counts: { pending: 0, processing: 0, failed7d: 0 },
      },
      isLoading: false,
    };
    const { container } = render(<MediaQueueWidget />);

    expect(screen.getByRole('img', { name: 'Video artifact' })).toBeTruthy();
    expect(container.querySelector(`img[src="${artifactUrl}"]`)).toBeNull();
  });

  it('replaces a failed image with a typed placeholder', () => {
    mockMediaJobs = {
      data: makeJobs([{ fileType: 'image' }]),
      isLoading: false,
    };
    const { container } = render(<MediaQueueWidget />);

    const image = container.querySelector('img[src="https://example.com/result.png"]')!;
    fireEvent.error(image);

    expect(screen.getByRole('img', { name: 'Image artifact' })).toBeTruthy();
    expect(container.querySelector('img[src="https://example.com/result.png"]')).toBeNull();
  });

  it('does not render an artifact thumbnail for an unsupported type', () => {
    mockMediaJobs = {
      data: makeJobs([{ artifactUrl: 'https://example.com/result.pdf', fileType: 'document' }]),
      isLoading: false,
    };
    render(<MediaQueueWidget />);

    expect(screen.queryByRole('img', { name: 'Image artifact' })).toBeNull();
    expect(screen.queryByRole('img', { name: 'Video artifact' })).toBeNull();
  });

  it('renders job ages in the selected UI language, not the global locale', () => {
    const originalLanguage = i18next.resolvedLanguage;
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'));

    try {
      mockMediaJobs = { data: makeJobs(), isLoading: false };
      render(<MediaQueueWidget />);

      expect(screen.getByText('vor 5 Minuten')).toBeTruthy();
      expect(screen.getByText('vor einer Stunde')).toBeTruthy();
      expect(dayjs.locale()).toBe('en');
    } finally {
      vi.useRealTimers();
      dayjs.locale('en');
      i18next.resolvedLanguage = originalLanguage;
    }
  });
});
