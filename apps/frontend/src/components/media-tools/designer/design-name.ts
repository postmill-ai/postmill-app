import dayjs, { type Dayjs } from 'dayjs';

export const defaultDesignName = (formatName: string, date: Dayjs = dayjs()): string =>
  `${formatName.trim() || 'Custom size'} · ${date.format('MMM D')}`;
