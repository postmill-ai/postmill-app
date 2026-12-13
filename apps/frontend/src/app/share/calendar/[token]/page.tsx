'use client';

import React from 'react';
import { useParams } from 'next/navigation';
import { PublicCalendar } from '@postmill-ai/frontend/components/launches/calendar/public-calendar';

export default function PublicCalendarSharePage() {
  const { token } = useParams<{ token: string }>();
  return <PublicCalendar token={token} />;
}
