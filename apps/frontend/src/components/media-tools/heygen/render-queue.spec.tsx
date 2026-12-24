import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (p: string) => p }),
}));

const mockOpenModal = vi.fn();
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal }),
}));

vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: (): null => null,
}));

const mockShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('@postmill-ai/frontend/components/media-tools/open-in-designer', () => ({
  openInDesigner: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/media-tools/promote-queue-artifact', () => ({
  promoteQueueArtifact: vi.fn(async () => ({ id: 'f1', path: '/uploads/avatar.mp4' })),
}));

import { promoteQueueArtifact } from '@postmill-ai/frontend/components/media-tools/promote-queue-artifact';
import { RenderQueue } from './render-queue';

const job = (over: Record<string, unknown> = {}) => ({
  id: 'h1',
  operation: 'video',
  status: 'completed',
  artifactUrl: '/uploads/avatar.mp4',
  fileId: 'f1',
  error: null,
  createdAt: '2026-07-01T00:00:00.000Z',
  ...over,
}) as any;

afterEach(cleanup);

describe('HeyGen RenderQueue', () => {
  it('opens the composer without marking the fallback date as explicit', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async (): Promise<never[]> => [],
    });
    mockOpenModal.mockClear();
    render(<RenderQueue jobs={[job()]} isLoading={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'Post' }));

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledOnce());
    const options = mockOpenModal.mock.calls[0][0] as {
      children: React.ReactElement<{ date?: unknown }>;
    };
    expect(options.children.props.date).toBeUndefined();
    expect(promoteQueueArtifact).not.toHaveBeenCalled();
  });

  it('copies the public artifact URL from a completed job', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<RenderQueue jobs={[job()]} isLoading={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'Copy Link' }));

    expect(writeText).toHaveBeenCalledWith('/uploads/avatar.mp4');
    await waitFor(() =>
      expect(mockShow).toHaveBeenCalledWith('URL copied to clipboard', 'success')
    );
  });

  it('offers no link copy while rendering or without an artifact', () => {
    render(
      <RenderQueue
        jobs={[job({ id: 'h2', status: 'processing' }), job({ id: 'h3', artifactUrl: null })]}
        isLoading={false}
      />
    );
    expect(screen.queryByRole('button', { name: 'Copy Link' })).toBeNull();
  });

  it('presents a completed text-to-speech bookkeeping row without actions', () => {
    const { container } = render(
      <RenderQueue
        jobs={[job({ operation: 'tts', status: 'done', artifactUrl: null, fileId: null })]}
        isLoading={false}
      />
    );

    expect(screen.getByText('Voiceover')).toBeTruthy();
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelector('audio')).toBeNull();
    expect(container.querySelector('video')).toBeNull();
  });

  it('renders an unrecognized job status instead of crashing', () => {
    render(<RenderQueue jobs={[job({ status: 'archived' })]} isLoading={false} />);

    expect(screen.getByText('archived')).toBeTruthy();
  });
});
