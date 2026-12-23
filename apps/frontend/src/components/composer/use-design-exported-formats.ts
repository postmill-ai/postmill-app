import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import type { DesignExportedFormatsBatchResponse } from '@postmill-ai/nestjs-libraries/media/designer-doc/design-exported-formats';
import { shouldRetryReadError } from '@postmill-ai/frontend/components/shared/swr-read-retry';

export const useDesignExportedFormats = (fileIds: string[]) => {
  const fetch = useFetch();
  const ids = [...new Set(fileIds)].sort();
  const path = ids.length
    ? `/media/designs/exported-formats?ids=${encodeURIComponent(ids.join(','))}`
    : null;
  return useSWR<DesignExportedFormatsBatchResponse>(
    path,
    async (url: string) => {
      const response = await fetch(url);
      if (!response.ok) {
        throw Object.assign(new Error('Could not load design formats'), {
          status: response.status,
        });
      }
      return response.json();
    },
    { shouldRetryOnError: shouldRetryReadError }
  );
};
