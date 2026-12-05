import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import type { DesignExportedFormatsResponse } from '@postmill-ai/nestjs-libraries/media/designer-doc/design-exported-formats';

export const useDesignExportedFormats = (fileId: string) => {
  const fetch = useFetch();
  return useSWR<DesignExportedFormatsResponse>(
    `/media/designs/exported-formats/${fileId}`,
    async (url) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Could not load design formats');
      return response.json();
    },
    { revalidateOnFocus: false },
  );
};
