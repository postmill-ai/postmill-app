import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { StockAudio } from './stock-audio';
import { StockVideos } from './stock-videos';
import { StockStickers } from './stock-stickers';

const search = vi.hoisted(() => ({ result: {} as any }));

vi.mock('./use-stock-search', () => ({ useStockSearch: () => search.result }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn() }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, any>) => {
    const escapeValue = params?.interpolation?.escapeValue !== false;
    return Object.entries(params || {})
      .filter(([name]) => name !== 'interpolation')
      .reduce(
        (text, [name, value]) =>
          text.replaceAll(
            `{{${name}}}`,
            escapeValue
              ? String(value).replaceAll('&', '&amp;').replaceAll("'", '&#39;').replaceAll('/', '&#x2F;')
              : String(value)
          ),
        fallback
      );
  },
}));

beforeEach(() => {
  search.result = {
    items: [],
    lastPage: { results: [], page: 1, totalPages: 1, configured: true, source: 'jamendo' },
    error: undefined,
    isLoading: false,
    isValidating: false,
    size: 1,
    setSize: vi.fn(),
    mutate: vi.fn(),
  };
});

describe('stock browser empty-search messages', () => {
  it('does not HTML-escape the audio query', async () => {
    render(<StockAudio />);

    fireEvent.change(screen.getByPlaceholderText('Search music & audio...'), {
      target: { value: "cats' tracks" },
    });

    expect(await screen.findByText('No audio for "cats\' tracks"')).toBeTruthy();
  });

  it('does not HTML-escape the video query', async () => {
    render(<StockVideos />);

    fireEvent.change(screen.getByPlaceholderText('Search videos...'), {
      target: { value: "cats' clips" },
    });

    expect(await screen.findByText('No videos for "cats\' clips"')).toBeTruthy();
  });

  it('does not HTML-escape the sticker query', async () => {
    render(<StockStickers />);

    fireEvent.change(screen.getByPlaceholderText('Search stickers...'), {
      target: { value: "cats' stickers" },
    });

    expect(await screen.findByText('No stickers for "cats\' stickers"')).toBeTruthy();
  });
});
