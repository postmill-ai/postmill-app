import React, { act } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ProductSceneDialog } from './product-scene-dialog';
import type { ProductSceneCandidate } from './product-scene';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    params ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(params[key])) : fallback,
}));

const candidate: ProductSceneCandidate = {
  outputIndex: 0,
  pageNumber: 0,
  history: [],
  historyIndex: 0,
  historyLength: 0,
  failures: [],
  targets: [{
    before: { id: 'product' } as any,
    outputId: 'out-1',
    outputIndex: 0,
    pageNumber: 0,
    name: 'Instagram Post',
    output: { width: 1080, height: 1080 },
    variations: [1, 2, 3].map((number) => ({
      id: `variation-${number}`,
      backgroundUrl: `/scene-${number}.png`,
      previewUrl: `data:image/jpeg;base64,${number}`,
    })),
  }],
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

    await waitFor(() => expect(onApply).toHaveBeenCalledWith(candidate, { 'out-1': 'variation-2' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('generates and applies independently reviewed variations for selected formats', async () => {
    const storyTarget = {
      ...candidate.targets[0],
      outputId: 'out-2',
      outputIndex: 1,
      name: 'Instagram Story',
      output: { width: 1080, height: 1920 },
      variations: candidate.targets[0].variations.map((variation) => ({
        ...variation,
        id: `story-${variation.id}`,
      })),
    };
    const multiCandidate = { ...candidate, targets: [candidate.targets[0], storyTarget] };
    const onPrepare = vi.fn().mockResolvedValue(multiCandidate);
    const onApply = vi.fn().mockResolvedValue(true);
    render(
      <ProductSceneDialog
        formats={[
          { id: 'out-1', name: 'Instagram Post', width: 1080, height: 1080 },
          { id: 'out-2', name: 'Instagram Story', width: 1080, height: 1920 },
        ]}
        activeOutputId="out-1"
        onPrepare={onPrepare}
        onApply={onApply}
        onDiscard={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('checkbox', { name: /Instagram Story/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate 6 backgrounds' }));
    await waitFor(() => expect(screen.getByRole('group', { name: 'Instagram Story previews' })).toBeTruthy());
    expect(onPrepare).toHaveBeenCalledWith({
      style: 'minimalist', prompt: undefined, targetOutputIds: ['out-1', 'out-2'],
    });

    const story = within(screen.getByRole('group', { name: 'Instagram Story previews' }));
    fireEvent.click(story.getByAltText('Background variation 2'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply result' }));
    await waitFor(() => expect(onApply).toHaveBeenCalledWith(multiCandidate, {
      'out-1': 'variation-1',
      'out-2': 'story-variation-2',
    }));
  });

  it('caps one run at four formats and twelve backgrounds', () => {
    const formats = [1, 2, 3, 4, 5].map((number) => ({
      id: `out-${number}`, name: `Format ${number}`, width: 1000, height: 1000,
    }));
    render(
      <ProductSceneDialog
        formats={formats}
        activeOutputId="out-1"
        onPrepare={vi.fn()}
        onApply={vi.fn()}
        onDiscard={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    for (const number of [2, 3, 4]) {
      fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(`Format ${number}`) }));
    }

    expect(screen.getByRole('checkbox', { name: /Format 5/ })).toHaveProperty('disabled', true);
    expect(screen.getByText('Up to 4 formats (12 backgrounds) per run.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Generate 12 backgrounds' })).toBeTruthy();
  });

  it('shows failed formats while applying successful results', async () => {
    const partialCandidate = {
      ...candidate,
      failures: [{ outputId: 'out-2', name: 'Instagram Story' }],
    };
    const onPrepare = vi.fn().mockResolvedValue(partialCandidate);
    const onApply = vi.fn().mockResolvedValue(true);
    render(
      <ProductSceneDialog
        formats={[
          { id: 'out-1', name: 'Instagram Post', width: 1080, height: 1080 },
          { id: 'out-2', name: 'Instagram Story', width: 1080, height: 1920 },
        ]}
        activeOutputId="out-1"
        onPrepare={onPrepare}
        onApply={onApply}
        onDiscard={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('checkbox', { name: /Instagram Story/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate 6 backgrounds' }));

    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Instagram Story could not be generated'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply result' }));
    await waitFor(() => expect(onApply).toHaveBeenCalledWith(partialCandidate, { 'out-1': 'variation-1' }));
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

  it('retains the applied candidate if the dialog unmounts during Apply', async () => {
    let resolveApply!: (applied: boolean) => void;
    const pendingApply = new Promise<boolean>((resolve) => { resolveApply = resolve; });
    const onDiscard = vi.fn();
    const view = render(
      <ProductSceneDialog
        onPrepare={vi.fn().mockResolvedValue(candidate)}
        onApply={vi.fn().mockReturnValue(pendingApply)}
        onDiscard={onDiscard}
        onCancel={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Generate 3 backgrounds' }));
    await waitFor(() => expect(screen.getByAltText('Background variation 1')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Apply result' }));

    view.unmount();
    expect(onDiscard).not.toHaveBeenCalled();
    await act(async () => {
      resolveApply(true);
      await pendingApply;
    });
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it('cleans the candidate when Apply rejects after the dialog has unmounted', async () => {
    let rejectApply!: (cause: Error) => void;
    const pendingApply = new Promise<boolean>((_resolve, reject) => { rejectApply = reject; });
    const onDiscard = vi.fn();
    const view = render(
      <ProductSceneDialog
        onPrepare={vi.fn().mockResolvedValue(candidate)}
        onApply={vi.fn().mockReturnValue(pendingApply)}
        onDiscard={onDiscard}
        onCancel={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Generate 3 backgrounds' }));
    await waitFor(() => expect(screen.getByAltText('Background variation 1')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Apply result' }));
    view.unmount();
    expect(onDiscard).not.toHaveBeenCalled();

    await act(async () => {
      rejectApply(new Error('Apply failed'));
      await pendingApply.catch(() => undefined);
    });
    await waitFor(() => expect(onDiscard).toHaveBeenCalledTimes(1));
  });

  it('still discards once on a plain close and after a failed Apply', async () => {
    const onDiscard = vi.fn();
    const view = render(
      <ProductSceneDialog
        onPrepare={vi.fn().mockResolvedValue(candidate)}
        onApply={vi.fn().mockRejectedValue(new Error('Apply failed'))}
        onDiscard={onDiscard}
        onCancel={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Generate 3 backgrounds' }));
    await waitFor(() => expect(screen.getByAltText('Background variation 1')).toBeTruthy());
    view.unmount();
    expect(onDiscard).toHaveBeenCalledTimes(1);

    const failedDiscard = vi.fn();
    const failedView = render(
      <ProductSceneDialog
        onPrepare={vi.fn().mockResolvedValue(candidate)}
        onApply={vi.fn().mockRejectedValue(new Error('Apply failed'))}
        onDiscard={failedDiscard}
        onCancel={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Generate 3 backgrounds' }));
    await waitFor(() => expect(screen.getByAltText('Background variation 1')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Apply result' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Apply failed'));
    failedView.unmount();
    expect(failedDiscard).toHaveBeenCalledTimes(1);
  });
});
