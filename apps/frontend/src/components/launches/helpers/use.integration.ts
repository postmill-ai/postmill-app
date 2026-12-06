'use client';

import { createContext, useContext } from 'react';
import type { Post } from '@prisma/client';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import dayjs from 'dayjs';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
export type IntegrationContextType = {
  date: dayjs.Dayjs;
  postState?: Post['state'];
  integration: Integrations | undefined;
  allIntegrations: Integrations[];
  value: Array<{
    content: string;
    id?: string;
    image?: Array<{
      path: string;
      id: string;
    }>;
  }>;
};
export const IntegrationContext = createContext<IntegrationContextType>({
  integration: undefined,
  value: [],
  date: newDayjs(),
  allIntegrations: [],
});
export const useIntegration = () => useContext(IntegrationContext);
