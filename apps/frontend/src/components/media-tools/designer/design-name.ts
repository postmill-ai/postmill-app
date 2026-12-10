import dayjs, { type Dayjs } from 'dayjs';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';

export const defaultDesignName = (formatName: string, date: Dayjs = dayjs()): string =>
  `${formatName.trim() || 'Custom size'} · ${formatDateForLanguage(date, 'MMM D')}`;
