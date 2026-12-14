'use client';

import React, { FC } from 'react';
import { CheckmarkIcon, CloseIcon } from '@postmill-ai/frontend/components/ui/icons';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

/** One folder a finished upload batch was filed into. */
export type UploadDestination = {
  /** `null` is the library root ("All Files"). */
  folderId: string | null;
  /** The full path ("Brand assets / Logos"), or `null` when it no longer resolves. */
  name: string | null;
};

/**
 * A receipt for uploads that finished somewhere other than the folder on
 * screen. A toast clears in a few seconds — long before someone who switched
 * folders notices it — so this stays until the destination is opened or the
 * notice is dismissed, and its action goes straight to the folder the rows
 * were saved in.
 */
export const UploadDestinationNotice: FC<{
  destinations: UploadDestination[];
  onOpen: (folderId: string | null) => void;
  onDismiss: () => void;
}> = ({ destinations, onOpen, onDismiss }) => {
  const t = useT();

  // The live region is always mounted — a region inserted together with its
  // text is not reliably announced — but its card only exists while there is a
  // destination to report, so an empty notice takes no space.
  return (
    <div role="status" aria-live="polite">
      {!!destinations.length && (
        <div className="mb-[15px] flex items-start gap-[10px] rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[12px]">
          <span
            aria-hidden="true"
            className="mt-[2px] flex h-[20px] w-[20px] shrink-0 items-center justify-center rounded-full bg-(--positive)/15 text-(--positive)"
          >
            <CheckmarkIcon size={12} />
          </span>
          <ul className="flex min-w-0 flex-1 list-none flex-col gap-[4px]">
            {destinations.map((destination) => (
              <li
                key={destination.folderId ?? 'root'}
                className="flex flex-wrap items-baseline gap-x-[10px] gap-y-[2px] text-[13px]"
              >
                <span className="text-textColor">
                  {destination.name
                    ? t(
                        'files_uploaded_to_folder',
                        'Files uploaded to “{{folder}}”',
                        {
                          folder: destination.name,
                          // Folder names are user content, not markup: escaping
                          // would show apostrophes and ampersands as entities.
                          interpolation: { escapeValue: false },
                        }
                      )
                    : t(
                        'files_uploaded_to_unknown_folder',
                        'Files uploaded to a folder that is no longer available'
                      )}
                </span>
                {destination.name && (
                  <button
                    type="button"
                    onClick={() => onOpen(destination.folderId)}
                    className="rounded-[4px] text-btnPrimaryAccent hover:underline"
                  >
                    {t('open_folder', 'Open folder')}
                  </button>
                )}
              </li>
            ))}
          </ul>
          <button
            type="button"
            aria-label={t('dismiss_upload_notice', 'Dismiss upload notice')}
            onClick={onDismiss}
            className="-m-[2px] shrink-0 rounded-[6px] p-[4px] text-newTableText transition-colors hover:bg-boxHover hover:text-textColor"
          >
            <CloseIcon size={14} />
          </button>
        </div>
      )}
    </div>
  );
};
