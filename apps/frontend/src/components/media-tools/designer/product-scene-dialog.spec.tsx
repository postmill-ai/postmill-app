import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ProductSceneDialog } from './product-scene-dialog';
import type { ProductSceneCandidate } from './product-scene';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    params ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(params[key])) : fallback,
}));

const candidate: ProductSceneCandidate = {
  before: { id: 'product' } as any,
  outputIndex: 0,
  pageNumber: 0,
  history: [],
  historyIndex: 0,
  historyLength: 0,
  output: { width: 1080, height: 1080 },
  beforePreviewUrl: 'data:image/jpeg;base64,before',
  variations: [1, 2, 3].map((number) => ({
    id: `variation-${number}`,
    backgroundUrl: `/scene-${number}.png`,
    previewUrl: `data:image/jpeg;base64,${number}`,
  })),
};

describe('ProductSceneDialog', () => {
  it('prepares three choices and applies the selected variation', async () => {
    const onPrepare = vi.fn().mockResolvedValue(candidate);
    const onApply = vi.fn().mockResolvedValue(true);
    const onCancel = vi.fn();
    render(
      <ProductSceneDialog
        onPrepare={onPrepare}
        onApply={onApply}
        onDiscard={vi.fn()}
        onCancel={onCancel}
      />
    );
    fireEvent.change(screen.getByLabelText('Advertising style'), { target: { value: 'lifestyle' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. warm morning light on a stone pedestal'), {
      target: { value: 'kitchen counter' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Generate 3 backgrounds' }));

    await waitFor(() => expect(screen.getAllByRole('button', { pressed: false }).length).toBeGreaterThan(0));
    expect(onPrepare).toHaveBeenCalledWith({ style: 'lifestyle', prompt: 'kitchen counter' });
    expect(screen.getByAltText('Background variation 1')).toBeTruthy();
    expect(screen.getByAltText('Background variation 3')).toBeTruthy();
    fireEvent.click(screen.getByAltText('Background variation 2'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply result' }));

    await waitFor(() => expect(onApply).toHaveBeenCalledWith(candidate, 'variation-2'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('discards generated assets when returning to settings', async () => {
    const onDiscard = vi.fn();
    render(
      <ProductSceneDialog
        onPrepare={vi.fn().mockResolvedValue(candidate)}
        onApply={vi.fn()}
        onDiscard={onDiscard}
        onCancel={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Generate 3 backgrounds' }));
    await waitFor(() => expect(screen.getByAltText('Background variation 1')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Change settings' }));
    expect(onDiscard).toHaveBeenCalledWith(candidate);
    expect(screen.getByRole('button', { name: 'Generate 3 backgrounds' })).toBeTruthy();
  });
});
