import React from 'react';
import { render, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  readables: [] as { description: string; value: unknown }[],
  action: undefined as
    | { handler: (args: { content: string[] }) => Promise<void> }
    | undefined,
  fetchImpl: vi.fn(),
}));

vi.mock('@copilotkit/react-core', () => ({
  useCopilotReadable: (readable: { description: string; value: unknown }) => {
    h.readables.push(readable);
  },
  useCopilotAction: (action: NonNullable<typeof h.action>) => {
    h.action = action;
  },
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => (...args: unknown[]) => h.fetchImpl(...args),
}));

import { EditorCopilotBridge } from './copilot-bridges';

const response = (body: unknown, ok = true) => ({
  ok,
  json: async () => body,
});

const latestReadable = (description: string) =>
  h.readables.filter((readable) => readable.description === description).at(-1);

const mediaDescription =
  'Attached media metadata for each post. postNumber is 1-based and matches the order of Current content of posts.';

describe('EditorCopilotBridge', () => {
  beforeEach(() => {
    h.readables = [];
    h.action = undefined;
    h.fetchImpl = vi.fn(async () => response({ results: [] }));
  });

  const renderBridge = (
    items: React.ComponentProps<typeof EditorCopilotBridge>['items'],
    setValue = vi.fn()
  ) => {
    const view = render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <EditorCopilotBridge items={items} setValue={setValue} />
      </SWRConfig>
    );
    return { ...view, setValue };
  };

  it('registers enriched media against the matching post and reads Designer names from export metadata', async () => {
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url.startsWith('/files/by-ids')) {
        return response({
          results: [
            {
              id: 'video-1',
              name: 'stored-video.mp4',
              originalName: 'launch-teaser.mp4',
              type: 'video/mp4',
              alt: 'Fetched video alt',
              description: 'Product launch teaser',
              metadata: {
                dimensions: { width: 1920, height: 1080 },
                durationMs: 12_500,
                sourceDesignName: 'Summer Launch',
              },
            },
            {
              id: 'image-1',
              name: 'photo.png',
              originalName: null,
              type: 'image',
              alt: 'Fetched image alt',
              description: null,
              metadata: { dimensions: { width: 1080, height: 1350 } },
            },
          ],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    renderBridge([
      {
        content: '',
        media: [
          {
            id: 'video-1',
            path: '/uploads/stored-video.mp4',
            alt: 'Local video alt',
          },
        ],
      },
      {
        content: 'Existing image caption',
        media: [
          {
            id: 'image-1',
            path: '/uploads/photo.png',
            alt: 'Locally edited image alt',
          },
        ],
      },
    ]);

    await waitFor(() => {
      expect(latestReadable(mediaDescription)?.value).toEqual([
        {
          postNumber: 1,
          media: [
            {
              fileName: 'launch-teaser.mp4',
              type: 'video',
              width: 1920,
              height: 1080,
              durationMs: 12_500,
              alt: 'Local video alt',
              description: 'Product launch teaser',
              sourceDesignName: 'Summer Launch',
            },
          ],
        },
        {
          postNumber: 2,
          media: [
            {
              fileName: 'photo.png',
              type: 'image',
              width: 1080,
              height: 1350,
              alt: 'Locally edited image alt',
            },
          ],
        },
      ]);
    });

    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.fetchImpl).toHaveBeenCalledWith(
      `/files/by-ids?ids=${encodeURIComponent('image-1,video-1')}`
    );
    const video = (latestReadable(mediaDescription)?.value as any[])[0]
      .media[0];
    expect(video).not.toHaveProperty('path');
    expect(video).not.toHaveProperty('metadata');
  });

  it('uses path fallbacks and converts durationSeconds without inventing unknown fields', async () => {
    h.fetchImpl = vi.fn(async () =>
      response({
        results: [
          {
            id: 'video-1',
            name: null,
            originalName: null,
            type: null,
            alt: null,
            description: null,
            metadata: {
              durationSeconds: 8.25,
              width: 1280,
              height: 720,
            },
          },
        ],
      })
    );

    renderBridge([
      {
        content: '',
        media: [{ id: 'video-1', path: '/uploads/fallback.mp4' }],
      },
    ]);

    await waitFor(() => {
      expect(latestReadable(mediaDescription)?.value).toEqual([
        {
          postNumber: 1,
          media: [
            {
              fileName: 'fallback.mp4',
              type: 'video',
              width: 1280,
              height: 720,
              durationMs: 8250,
            },
          ],
        },
      ]);
    });
  });

  it('falls back to file alt text when the composer media alt is empty', async () => {
    h.fetchImpl = vi.fn(async () =>
      response({
        results: [
          {
            id: 'image-1',
            name: 'photo.png',
            originalName: null,
            type: 'image',
            alt: 'Fetched image alt',
            description: null,
            metadata: null,
          },
        ],
      })
    );

    renderBridge([
      {
        content: '',
        media: [{ id: 'image-1', path: '/uploads/photo.png', alt: '' }],
      },
    ]);

    await waitFor(() => {
      expect(latestReadable(mediaDescription)?.value).toEqual([
        {
          postNumber: 1,
          media: [
            {
              fileName: 'photo.png',
              type: 'image',
              alt: 'Fetched image alt',
            },
          ],
        },
      ]);
    });
  });

  it('uses the shared extension helper for AVI and MKV video fallbacks', async () => {
    renderBridge([
      {
        content: '',
        media: [
          { id: 'avi-1', path: '/uploads/legacy.avi' },
          { id: 'mkv-1', path: '/uploads/source.mkv' },
        ],
      },
    ]);

    await waitFor(() => {
      expect(latestReadable(mediaDescription)?.value).toEqual([
        {
          postNumber: 1,
          media: [
            { fileName: 'legacy.avi', type: 'video' },
            { fileName: 'source.mkv', type: 'video' },
          ],
        },
      ]);
    });
  });

  it('keeps useful composer fallbacks when metadata lookup fails', async () => {
    h.fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    });

    renderBridge([
      {
        content: 'Caption',
        media: [{ id: 'image-1', path: '/uploads/offline.png' }],
      },
    ]);

    await waitFor(() => expect(h.fetchImpl).toHaveBeenCalledTimes(1));
    expect(latestReadable(mediaDescription)?.value).toEqual([
      {
        postNumber: 1,
        media: [{ fileName: 'offline.png', type: 'image' }],
      },
    ]);
  });

  it('does not fetch without attachments and preserves the text readable and setPosts action', async () => {
    const { setValue } = renderBridge([
      { content: 'First post', media: [] },
      { content: 'Second post' },
    ]);

    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(latestReadable('Current content of posts')?.value).toEqual([
      'First post',
      'Second post',
    ]);
    expect(latestReadable(mediaDescription)?.value).toEqual([
      { postNumber: 1, media: [] },
      { postNumber: 2, media: [] },
    ]);

    await h.action?.handler({ content: ['Updated first post'] });
    expect(setValue).toHaveBeenCalledWith(['Updated first post']);
  });
});
