import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageAiTools } from './image-ai-tools';
import type { DesignerElement } from '../designer.store';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  aiImageToImage: vi.fn(),
  aiUpscale: vi.fn(),
  aiInpaint: vi.fn(),
  aiDetectSubject: vi.fn(),
  aiRemoveBackground: vi.fn(),
  applyAiRemoveBackground: vi.fn(),
  discardBackgroundRemovalAsset: vi.fn(),
  saveStickerToBrand: vi.fn(),
  openModal: vi.fn(),
  aiActive: true,
  toasterShow: vi.fn(),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toasterShow }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-media-tools-status', () => ({
  useMediaToolsStatus: () => ({ operationAvailable: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => mocks.aiActive,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mocks.openModal }),
}));
vi.mock('../ai-image-actions', () => ({
  aiImageToImage: mocks.aiImageToImage,
  aiUpscale: mocks.aiUpscale,
  aiInpaint: mocks.aiInpaint,
  aiDetectSubject: mocks.aiDetectSubject,
  aiRemoveBackground: mocks.aiRemoveBackground,
  applyAiRemoveBackground: mocks.applyAiRemoveBackground,
}));
vi.mock('../background-removal-asset', () => ({
  discardBackgroundRemovalAsset: mocks.discardBackgroundRemovalAsset,
}));
vi.mock('../outpaint-dialog', () => ({ OutpaintDialog: () => null }));
vi.mock('../outpaint', () => ({
  applyAiOutpaint: vi.fn(),
  applyWholePageOutpaint: vi.fn(),
  cleanupOutpaintCandidate: vi.fn(),
  prepareAiOutpaint: vi.fn(),
  prepareWholePageOutpaint: vi.fn(),
}));
vi.mock('../background-removal-dialog', () => ({ BackgroundRemovalDialog: () => null }));
vi.mock('../sticker-export', () => ({ saveStickerToBrand: mocks.saveStickerToBrand }));
vi.mock('../magic-grab', () => ({ prepareStaticMagicGrab: vi.fn(), applyStaticMagicGrab: vi.fn() }));
vi.mock('../magic-grab-modal', () => ({ openMagicGrabReview: vi.fn() }));

const element = (id = 'image-1') => ({
  id,
  type: 'image',
  src: `/uploads/${id}.png`,
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
}) as DesignerElement;
const store = { getState: () => ({ doc: { outputs: [{ width: 400, height: 300 }], currentOutput: 0 } }) };

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.aiImageToImage.mockReset();
  mocks.aiUpscale.mockReset();
  mocks.aiInpaint.mockReset();
  mocks.aiDetectSubject.mockReset();
  mocks.aiRemoveBackground.mockReset();
  mocks.applyAiRemoveBackground.mockReset();
  mocks.discardBackgroundRemovalAsset.mockReset();
  mocks.discardBackgroundRemovalAsset.mockResolvedValue(undefined);
  mocks.saveStickerToBrand.mockReset();
  mocks.openModal.mockReset();
  mocks.toasterShow.mockReset();
  mocks.aiActive = true;
});

afterEach(() => vi.restoreAllMocks());

describe('ImageAiTools', () => {
  it('groups each description, prompt, and Generate action in an accessible expandable card', async () => {
    mocks.aiImageToImage.mockResolvedValue(true);
    render(<ImageAiTools element={element()} store={store} />);
    const trigger = screen.getByRole('button', { name: 'Image to Image', exact: true });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-controls')).toBeNull();
    expect(screen.queryByText('Transform the selected image with a prompt while using it as the source.')).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger.getAttribute('aria-controls')).toBe('ai-tool-image-to-image');
    expect(document.getElementById('ai-tool-image-to-image')).not.toBeNull();
    expect(screen.getByText('Transform the selected image with a prompt while using it as the source.')).toBeTruthy();
    const generate = screen.getByRole('button', { name: 'Generate', exact: true }) as HTMLButtonElement;
    expect(generate.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Image to Image' }), { target: { value: '  watercolor sketch  ' } });
    expect(generate.disabled).toBe(false);
    fireEvent.click(generate);

    await waitFor(() => expect(mocks.aiImageToImage).toHaveBeenCalledTimes(1));
    expect(mocks.aiImageToImage).toHaveBeenCalledWith(
      expect.objectContaining({ elementId: 'image-1' }),
      'watercolor sketch'
    );
  });

  it('offers product scene generation through the existing Inspector AI tools', () => {
    render(<ImageAiTools element={element()} store={store} />);
    const trigger = screen.getByRole('button', { name: 'Generate Background', exact: true });
    fireEvent.click(trigger);
    expect(screen.getByText('Create studio or lifestyle advertising scenes while keeping your product intact and editable.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create product scene…' })).toHaveProperty('disabled', false);
  });

  it('preserves a draft across collapse but not across a keyed target change', () => {
    const { rerender } = render(<ImageAiTools key="image-1" element={element('image-1')} store={store} />);
    const open = () => fireEvent.click(screen.getByRole('button', { name: 'Image to Image', exact: true }));
    open();
    fireEvent.change(screen.getByRole('textbox', { name: 'Image to Image' }), { target: { value: 'first image draft' } });
    open();
    open();
    expect((screen.getByRole('textbox', { name: 'Image to Image' }) as HTMLInputElement).value).toBe('first image draft');

    rerender(<ImageAiTools key="image-2" element={element('image-2')} store={store} />);
    open();
    expect((screen.getByRole('textbox', { name: 'Image to Image' }) as HTMLInputElement).value).toBe('');
  });

  it('requires an inpaint prompt and mask before Generate', () => {
    render(<ImageAiTools element={element()} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Inpaint', exact: true }));
    const generate = screen.getByRole('button', { name: 'Generate', exact: true }) as HTMLButtonElement;
    expect(generate.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Inpaint' }), { target: { value: 'remove the sign' } });
    expect(generate.disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Draw mask…', exact: true })).toBeTruthy();
    expect(mocks.aiInpaint).not.toHaveBeenCalled();
  });

  it('uploads inpaint masks as internal design assets', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
      callback(new Blob(['mask'], { type: 'image/png' }));
    });
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ path: '/uploads/mask.png' }) });
    render(<ImageAiTools element={element()} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Inpaint', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Draw mask…', exact: true }));
    fireEvent.load(document.querySelector('img')!);
    fireEvent.click(screen.getByRole('button', { name: 'Done', exact: true }));

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith('/files/upload-simple', {
      method: 'POST', body: expect.any(FormData),
    }));
    const body = mocks.fetch.mock.calls[0][1].body as FormData;
    expect(body.get('file')).toBeInstanceOf(Blob);
    expect(body.get('internal')).toBe('design-asset');
  });

  it('disables an uploaded inpaint mask after same-ID source replacement', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
      callback(new Blob(['mask'], { type: 'image/png' }));
    });
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ path: '/uploads/mask-a.png' }) });
    const original = element();
    const { rerender } = render(<ImageAiTools element={original} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Inpaint', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Draw mask…', exact: true }));
    fireEvent.load(document.querySelector('img')!);
    fireEvent.click(screen.getByRole('button', { name: 'Done', exact: true }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Inpaint' }), { target: { value: 'remove the sign' } });
    const generate = screen.getByRole('button', { name: 'Generate', exact: true }) as HTMLButtonElement;
    await waitFor(() => expect(generate.disabled).toBe(false));

    rerender(<ImageAiTools element={{ ...original, src: '/uploads/replacement.png' }} store={store} />);

    expect(screen.queryByText('Mask ready')).toBeNull();
    expect(generate.disabled).toBe(true);
    fireEvent.click(generate);
    expect(mocks.aiInpaint).not.toHaveBeenCalled();
  });

  it('restores the source mask and prompt after undoing an inpaint', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
      callback(new Blob(['mask'], { type: 'image/png' }));
    });
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ path: '/uploads/mask-a.png' }) });
    mocks.aiInpaint.mockResolvedValue(true);
    const original = element();
    const { rerender } = render(<ImageAiTools element={original} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Inpaint', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Draw mask…', exact: true }));
    fireEvent.load(document.querySelector('img')!);
    fireEvent.click(screen.getByRole('button', { name: 'Done', exact: true }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Inpaint' }), { target: { value: 'remove the sign' } });
    const generate = screen.getByRole('button', { name: 'Generate', exact: true }) as HTMLButtonElement;
    await waitFor(() => expect(generate.disabled).toBe(false));

    rerender(<ImageAiTools element={{ ...original, src: '/uploads/inpainted.png' }} store={store} />);
    expect(generate.disabled).toBe(true);

    rerender(<ImageAiTools element={original} store={store} />);
    expect(generate.disabled).toBe(false);
    fireEvent.click(generate);

    await waitFor(() => expect(mocks.aiInpaint).toHaveBeenCalledWith(
      expect.objectContaining({ elementId: 'image-1' }),
      { maskUrl: '/uploads/mask-a.png', prompt: 'remove the sign' }
    ));
  });

  it('does not attach a late mask upload to a replacement source', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
      callback(new Blob(['mask'], { type: 'image/png' }));
    });
    let finishUpload!: (response: { ok: boolean; json: () => Promise<{ path: string }> }) => void;
    mocks.fetch.mockImplementation(() => new Promise((resolve) => {
      finishUpload = resolve;
    }));
    const original = element();
    const { rerender } = render(<ImageAiTools element={original} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Inpaint', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Draw mask…', exact: true }));
    fireEvent.load(document.querySelector('img')!);
    fireEvent.click(screen.getByRole('button', { name: 'Done', exact: true }));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));

    rerender(<ImageAiTools element={{ ...original, src: '/uploads/replacement.png' }} store={store} />);
    await act(async () => finishUpload({ ok: true, json: async () => ({ path: '/uploads/mask-a.png' }) }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Inpaint' }), { target: { value: 'remove the sign' } });

    const generate = screen.getByRole('button', { name: 'Generate', exact: true }) as HTMLButtonElement;
    expect(generate.disabled).toBe(true);
    fireEvent.click(generate);
    expect(mocks.aiInpaint).not.toHaveBeenCalled();
  });

  it('auto-detects the subject for the selected image when AI is active', async () => {
    render(<ImageAiTools element={element()} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Auto-detect Subject', exact: true }));
    expect(screen.getByText('Find the main subject and set the focal point so crops and frames keep it in view.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Generate', exact: true }));

    await waitFor(() => expect(mocks.aiDetectSubject).toHaveBeenCalledTimes(1));
    expect(mocks.aiDetectSubject).toHaveBeenCalledWith(
      expect.objectContaining({ elementId: 'image-1' })
    );
  });

  it('discards a background-removal cutout once when the review is dismissed', async () => {
    mocks.aiRemoveBackground.mockResolvedValue({
      before: { src: '/uploads/source.png' },
      asset: { fileId: 'cutout-1', src: '/uploads/cutout.png' },
    });
    render(<ImageAiTools element={element()} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Background', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate', exact: true }));

    await waitFor(() => expect(mocks.openModal).toHaveBeenCalledTimes(1));
    const modal = mocks.openModal.mock.calls[0][0];
    modal.onClose();
    modal.onDismiss();

    await waitFor(() => expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledTimes(1));
    expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledWith(mocks.fetch, 'cutout-1');
  });

  it('does not discard the cutout while Apply is still running', async () => {
    mocks.aiRemoveBackground.mockResolvedValue({
      before: { src: '/uploads/source.png' },
      asset: { fileId: 'cutout-1', src: '/uploads/cutout.png' },
    });
    let finishApply!: (applied: boolean) => void;
    mocks.applyAiRemoveBackground.mockImplementation(() => new Promise<boolean>((resolve) => {
      finishApply = resolve;
    }));
    render(<ImageAiTools element={element()} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Background', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate', exact: true }));

    await waitFor(() => expect(mocks.openModal).toHaveBeenCalledTimes(1));
    const modal = mocks.openModal.mock.calls[0][0];
    const close = vi.fn();
    const dialog = modal.children(close).props.children;
    const applying = dialog.props.onApply('cover', false);
    modal.onClose();
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalled();

    finishApply(true);
    await applying;
    expect(close).toHaveBeenCalledTimes(1);
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalled();
  });

  it('discards the cutout when Apply fails after the review was dismissed', async () => {
    mocks.aiRemoveBackground.mockResolvedValue({
      before: { src: '/uploads/source.png' },
      asset: { fileId: 'cutout-1', src: '/uploads/cutout.png' },
    });
    let failApply!: (error: Error) => void;
    mocks.applyAiRemoveBackground.mockImplementation(() => new Promise<boolean>((_resolve, reject) => {
      failApply = reject;
    }));
    render(<ImageAiTools element={element()} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Background', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate', exact: true }));

    await waitFor(() => expect(mocks.openModal).toHaveBeenCalledTimes(1));
    const modal = mocks.openModal.mock.calls[0][0];
    const dialog = modal.children(vi.fn()).props.children;
    const applying = dialog.props.onApply('cover', false);
    modal.onDismiss();
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalled();

    failApply(new Error('upload failed'));
    await expect(applying).rejects.toThrow('upload failed');
    await waitFor(() => expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledWith(mocks.fetch, 'cutout-1'));
  });

  it('discards only the cutout once when the review closes after a sticker save', async () => {
    mocks.aiRemoveBackground.mockResolvedValue({
      before: { src: '/uploads/source.png' },
      asset: { fileId: 'cutout-1', src: '/uploads/cutout.png' },
    });
    mocks.saveStickerToBrand.mockResolvedValue({ fileId: 'sticker-1' });
    render(<ImageAiTools element={element()} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Background', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate', exact: true }));

    await waitFor(() => expect(mocks.openModal).toHaveBeenCalledTimes(1));
    const modal = mocks.openModal.mock.calls[0][0];
    const close = vi.fn();
    const dialog = modal.children(close).props.children;
    await dialog.props.onSaveSticker({}, { id: 'brand-1' });
    await dialog.props.onCancel();
    modal.onClose();
    modal.onDismiss();

    expect(mocks.saveStickerToBrand).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledTimes(1);
    expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledWith(mocks.fetch, 'cutout-1');
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalledWith(mocks.fetch, 'sticker-1');
  });

  it('defers cutout discard until an in-flight sticker save settles', async () => {
    mocks.aiRemoveBackground.mockResolvedValue({
      before: { src: '/uploads/source.png' },
      asset: { fileId: 'cutout-1', src: '/uploads/cutout.png' },
    });
    let finishSave!: () => void;
    mocks.saveStickerToBrand.mockImplementation(() => new Promise<void>((resolve) => {
      finishSave = resolve;
    }));
    render(<ImageAiTools element={element()} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Background', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate', exact: true }));

    await waitFor(() => expect(mocks.openModal).toHaveBeenCalledTimes(1));
    const modal = mocks.openModal.mock.calls[0][0];
    const dialog = modal.children(vi.fn()).props.children;
    const saving = dialog.props.onSaveSticker({}, { id: 'brand-1' });
    modal.onDismiss();
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalled();

    finishSave();
    await saving;
    await waitFor(() => expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledTimes(1));
    expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledWith(mocks.fetch, 'cutout-1');
  });

  it('keeps and applies the cutout when Apply follows a sticker save', async () => {
    mocks.aiRemoveBackground.mockResolvedValue({
      before: { src: '/uploads/source.png' },
      asset: { fileId: 'cutout-1', src: '/uploads/cutout.png' },
    });
    mocks.saveStickerToBrand.mockResolvedValue({ fileId: 'sticker-1' });
    mocks.applyAiRemoveBackground.mockResolvedValue(true);
    render(<ImageAiTools element={element()} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Background', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate', exact: true }));

    await waitFor(() => expect(mocks.openModal).toHaveBeenCalledTimes(1));
    const modal = mocks.openModal.mock.calls[0][0];
    const close = vi.fn();
    const dialog = modal.children(close).props.children;
    await dialog.props.onSaveSticker({}, { id: 'brand-1' });
    await dialog.props.onApply('cover', false);
    modal.onClose();
    modal.onDismiss();

    expect(mocks.applyAiRemoveBackground).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalled();
  });

  it('discards the cutout when a sticker save fails after the review was dismissed', async () => {
    mocks.aiRemoveBackground.mockResolvedValue({
      before: { src: '/uploads/source.png' },
      asset: { fileId: 'cutout-1', src: '/uploads/cutout.png' },
    });
    let failSave!: (error: Error) => void;
    mocks.saveStickerToBrand.mockImplementation(() => new Promise<void>((_resolve, reject) => {
      failSave = reject;
    }));
    render(<ImageAiTools element={element()} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Background', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate', exact: true }));

    await waitFor(() => expect(mocks.openModal).toHaveBeenCalledTimes(1));
    const modal = mocks.openModal.mock.calls[0][0];
    const dialog = modal.children(vi.fn()).props.children;
    const saving = dialog.props.onSaveSticker({}, { id: 'brand-1' });
    modal.onClose();
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalled();

    failSave(new Error('render failed'));
    await expect(saving).rejects.toThrow('render failed');
    await waitFor(() => expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledWith(mocks.fetch, 'cutout-1'));
  });

  it('hides the Auto-detect Subject card when AI is inactive', () => {
    mocks.aiActive = false;
    render(<ImageAiTools element={element()} store={store} />);
    expect(screen.queryByRole('button', { name: 'Auto-detect Subject', exact: true })).toBeNull();
  });

  it('reports subject detection failures', async () => {
    mocks.aiDetectSubject.mockRejectedValue(new Error('upstream exploded'));
    render(<ImageAiTools element={element()} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Auto-detect Subject', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate', exact: true }));

    await waitFor(() => expect(mocks.toasterShow).toHaveBeenCalledWith('upstream exploded', 'warning'));
    expect(mocks.aiDetectSubject).toHaveBeenCalledTimes(1);
  });
});
