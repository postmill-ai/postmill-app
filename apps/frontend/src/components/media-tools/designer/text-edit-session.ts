/**
 * Signals between the text editing overlay and the Text panel.
 *
 * The panel remembers the last non-empty highlight so a click from the editor
 * straight into the Inspector can style exactly that range. The memory is only
 * valid while the edit session that captured it is still current — an Escape
 * discards the edit and unmounts the overlay with no blur, and an edit target
 * that vanishes mid-edit unmounts without the user ever moving focus. In both
 * cases the remembered offsets address text nobody has highlighted any more,
 * so the overlay announces the discarded session and the panel forgets them.
 *
 * The DOM event keeps the two components decoupled: the overlay is rendered by
 * the canvas (image and video documents alike) and the panel sits in the
 * Inspector, with no shared provider between them.
 */
export const TEXT_EDIT_DISCARDED_EVENT = 'designer-text-edit-discarded';

export interface TextEditDiscardedDetail {
  elementId: string;
}

/** Announce that the edit session for `elementId` ended without the panel. */
export const announceTextEditDiscarded = (elementId: string): void => {
  if (typeof document === 'undefined') return;
  document.dispatchEvent(
    new CustomEvent<TextEditDiscardedDetail>(TEXT_EDIT_DISCARDED_EVENT, {
      detail: { elementId },
    })
  );
};

/** Listen for discarded edit sessions; returns the unsubscribe function. */
export const onTextEditDiscarded = (
  listener: (elementId: string) => void
): (() => void) => {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<TextEditDiscardedDetail>).detail;
    if (detail?.elementId) listener(detail.elementId);
  };
  document.addEventListener(TEXT_EDIT_DISCARDED_EVENT, handler);
  return () => document.removeEventListener(TEXT_EDIT_DISCARDED_EVENT, handler);
};
