'use client';

import React from 'react';
import { StudioShell } from '@postmill-ai/frontend/components/media-tools/studio-kit/studio-shell';
import { toapisDescriptor } from './descriptor';

export function ToApisStudio() {
  return <StudioShell descriptor={toapisDescriptor} />;
}
