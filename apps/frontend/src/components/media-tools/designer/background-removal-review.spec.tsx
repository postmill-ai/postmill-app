import { beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { openBackgroundRemovalReview } from './background-removal-review';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  applyAiRemoveBackground: vi.fn(),
  discardBackgroundRemovalAsset: vi.fn(),
  saveStickerToBrand: vi.fn(),
  openModal: vi.fn(),
}));

vi.mock('./ai-image-actions', () => ({
  applyAiRemoveBackground: mocks.applyAiRemoveBackground,
}));
vi.mock('./background-removal-asset', () => ({
  discardBackgroundRemovalAsset: mocks.discardBackgroundRemovalAsset,
}));
vi.mock('./sticker-export', () => ({
  saveStickerToBrand: mocks.saveStickerToBrand,
}));

const store = {
  getState: () => ({
    doc: { outputs: [{ width: 400, height: 300 }], currentOutput: 0 },
  }),
} as any;
const candidate = {
  before: { src: '/uploads/source.png' },
  asset: { fileId: 'cutout-1', src: '/uploads/cutout.png' },
} as any;
const t = (_key: string, fallback: string) => fallback;

const openReview = () => {
  openBackgroundRemovalReview({
    fetch: mocks.fetch,
    store,
    modals: { openModal: mocks.openModal } as any,
    t,
    candidate,
  });
  return mocks.openModal.mock.calls[0][0];
};
const dialogFor = (modal: any, close = vi.fn()) =>
  modal.children(close).props.children;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.discardBackgroundRemovalAsset.mockResolvedValue(undefined);
});

describe('openBackgroundRemovalReview', () => {
  it('discards the cutout and closes on Cancel', async () => {
    const modal = openReview();
    const close = vi.fn();
    const dialog = dialogFor(modal, close);

    await dialog.props.onCancel();

    expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledWith(mocks.fetch, 'cutout-1');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('discards the cutout once on close', async () => {
    const modal = openReview();

    modal.onClose();
    modal.onClose();

    await waitFor(() => expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledTimes(1));
    expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledWith(mocks.fetch, 'cutout-1');
  });

  it('discards the cutout once on dismiss', async () => {
    const modal = openReview();

    modal.onDismiss();
    modal.onDismiss();

    await waitFor(() => expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledTimes(1));
    expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledWith(mocks.fetch, 'cutout-1');
  });

  it('does not discard the cutout while Apply is still running', async () => {
    let finishApply!: (applied: boolean) => void;
    mocks.applyAiRemoveBackground.mockImplementation(() => new Promise<boolean>((resolve) => {
      finishApply = resolve;
    }));
    const modal = openReview();
    const close = vi.fn();
    const dialog = dialogFor(modal, close);
    const applying = dialog.props.onApply('cover', false);

    modal.onClose();
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalled();

    finishApply(true);
    await applying;
    expect(close).toHaveBeenCalledTimes(1);
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalled();
  });

  it('discards the cutout when Apply fails after the review was dismissed', async () => {
    let failApply!: (error: Error) => void;
    mocks.applyAiRemoveBackground.mockImplementation(() => new Promise<boolean>((_resolve, reject) => {
      failApply = reject;
    }));
    const modal = openReview();
    const dialog = dialogFor(modal);
    const applying = dialog.props.onApply('cover', false);

    modal.onDismiss();
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalled();

    failApply(new Error('upload failed'));
    await expect(applying).rejects.toThrow('upload failed');
    await waitFor(() => expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledWith(mocks.fetch, 'cutout-1'));
  });

  it('defers cutout discard until an in-flight sticker save settles', async () => {
    let finishSave!: () => void;
    mocks.saveStickerToBrand.mockImplementation(() => new Promise<void>((resolve) => {
      finishSave = resolve;
    }));
    const modal = openReview();
    const dialog = dialogFor(modal);
    const saving = dialog.props.onSaveSticker({}, { id: 'brand-1' });

    modal.onDismiss();
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalled();

    finishSave();
    await saving;
    await waitFor(() => expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledTimes(1));
    expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledWith(mocks.fetch, 'cutout-1');
  });

  it('discards only the cutout once when the review closes after a sticker save and Cancel', async () => {
    mocks.saveStickerToBrand.mockResolvedValue({ fileId: 'sticker-1' });
    const modal = openReview();
    const close = vi.fn();
    const dialog = dialogFor(modal, close);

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

  it('keeps and applies the cutout when Apply follows a sticker save', async () => {
    mocks.saveStickerToBrand.mockResolvedValue({ fileId: 'sticker-1' });
    mocks.applyAiRemoveBackground.mockResolvedValue(true);
    const modal = openReview();
    const close = vi.fn();
    const dialog = dialogFor(modal, close);

    await dialog.props.onSaveSticker({}, { id: 'brand-1' });
    await dialog.props.onApply('cover', false);
    modal.onClose();
    modal.onDismiss();

    expect(mocks.applyAiRemoveBackground).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalled();
  });

  it('discards the cutout when a sticker save fails after the review was dismissed', async () => {
    let failSave!: (error: Error) => void;
    mocks.saveStickerToBrand.mockImplementation(() => new Promise<void>((_resolve, reject) => {
      failSave = reject;
    }));
    const modal = openReview();
    const dialog = dialogFor(modal);
    const saving = dialog.props.onSaveSticker({}, { id: 'brand-1' });

    modal.onClose();
    expect(mocks.discardBackgroundRemovalAsset).not.toHaveBeenCalled();

    failSave(new Error('render failed'));
    await expect(saving).rejects.toThrow('render failed');
    await waitFor(() => expect(mocks.discardBackgroundRemovalAsset).toHaveBeenCalledWith(mocks.fetch, 'cutout-1'));
  });
});
