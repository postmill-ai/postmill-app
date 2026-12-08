import dayjs from 'dayjs';
import {
  getTimezone,
  newDayjs,
} from '@postmill-ai/frontend/components/layout/set.timezone';

// Build the instant for an hour row in the calendar's zone. Adding hours to
// midnight is instant arithmetic and keeps midnight's offset, so after a DST
// change every later hour is an hour off.
export const hourDate = (date: dayjs.Dayjs, hour: number) =>
  newDayjs(
    dayjs.tz(
      `${date.format('YYYY-MM-DD')}T${String(hour).padStart(2, '0')}:00`,
      getTimezone()
    )
  );
