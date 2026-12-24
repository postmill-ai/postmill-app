'use client';

import { TrackEnum } from '@postmill-ai/nestjs-libraries/user/track.enum';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useCallback } from 'react';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';

declare global {
  interface Window {
    fbq?: (
      event: 'track',
      name: string,
      parameters?: Record<string, unknown>,
      options?: { eventID: string }
    ) => void;
  }
}

/**
 * Tracking hook. Accept the user object as an argument to avoid importing the
 * frontend app's user context into shared libraries (breaks the
 * react-shared-libraries -> apps/frontend cycle).
 */
export const useTrack = (user?: { id?: string } | null) => {
  const fetch = useFetch();
  const { facebookPixel } = useVariables();
  return useCallback(
    async (track: TrackEnum, additional?: Record<string, any>) => {
      if (!facebookPixel) {
        return;
      }
      try {
        const { track: uq } = await (
          await fetch(user?.id ? `/user/t` : `/public/t`, {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              tt: track,
              ...(additional
                ? {
                    additional,
                  }
                : {}),
            }),
          })
        ).json();
        if (window.fbq) {
          window.fbq('track', TrackEnum[track], additional, {
            eventID: uq,
          });
        }
      } catch (e) {
        // Silently ignore tracking errors so they never break the UI.
      }
    },
    [user, fetch, facebookPixel]
  );
};
