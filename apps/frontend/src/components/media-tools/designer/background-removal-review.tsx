'use client';

import React from 'react';
import {
  applyAiRemoveBackground,
  type StaticBackgroundRemovalCandidate,
} from './ai-image-actions';
import { BackgroundRemovalDialog } from './background-removal-dialog';
import { BrandKitModalProvider } from './brand-kit-context';
import { saveStickerToBrand } from './sticker-export';
import { discardBackgroundRemovalAsset } from './background-removal-asset';

type Modals = ReturnType<typeof import('@postmill-ai/frontend/components/layout/new-modal').useModals>;
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type StoreApi = ReturnType<typeof import('./designer.store').createDesignerStore>;

export const openBackgroundRemovalReview = ({
  fetch,
  store,
  modals,
  t,
  candidate,
}: {
  fetch: FetchLike;
  store: StoreApi;
  modals: Modals;
  t: (key: string, fallback: string) => string;
  candidate: StaticBackgroundRemovalCandidate;
}): void => {
  let preserveAsset = false;
  let applying = false;
  let dismissed = false;
  let discardPromise: Promise<void> | undefined;
  const discard = () => {
    if (preserveAsset || applying) return Promise.resolve();
    if (!discardPromise) {
      discardPromise = discardBackgroundRemovalAsset(fetch, candidate.asset.fileId)
        .catch((err) => {
          discardPromise = undefined;
          throw err;
        });
    }
    return discardPromise;
  };
  const dismiss = () => {
    dismissed = true;
    void discard().catch(() => undefined);
  };
  modals.openModal({
    title: t('designer_review_background_removal', 'Review background removal'),
    size: 720,
    onClose: dismiss,
    onDismiss: dismiss,
    children: (close: () => void) => (
      <BrandKitModalProvider store={store}>
        <BackgroundRemovalDialog
          originalUrl={candidate.before.src!}
          asset={candidate.asset}
          onCancel={async () => {
            await discard();
            close();
          }}
          onApply={async (fit, sticker) => {
            applying = true;
            try {
              const state = store.getState();
              const output = state.doc.outputs[state.currentOutput];
              const applied = await applyAiRemoveBackground({ store, candidate, output, fit, fetch, sticker, preserveAsset });
              if (applied) {
                preserveAsset = true;
                close();
              } else throw new Error(t('designer_bg_result_outdated', 'The design changed while this result was being prepared. Please generate it again.'));
            } finally {
              applying = false;
              if (dismissed && !preserveAsset) {
                void discard().catch(() => undefined);
              }
            }
          }}
          onSaveSticker={async (settings, brand) => {
            applying = true;
            try {
              await saveStickerToBrand({
                fetch,
                doc: store.getState().doc,
                asset: candidate.asset,
                settings,
                brand,
              });
            } finally {
              applying = false;
              if (dismissed && !preserveAsset) {
                void discard().catch(() => undefined);
              }
            }
          }}
        />
      </BrandKitModalProvider>
    ),
  });
};
