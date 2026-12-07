import { isUSCitizen } from '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils';

export const convertTimeFormatBasedOnLocality = (time: number) => {
  if (isUSCitizen()) {
    return `${time % 12 || 12}:00 ${time >= 12 ? 'PM' : 'AM'}`;
  }
  return `${time}:00`;
};
