'use client';

import React from 'react';
import { StudioShell } from '@postmill-ai/frontend/components/media-tools/studio-kit/studio-shell';
import { beatapiDescriptor } from './descriptor';

export function BeatApiStudio() {
  return <StudioShell descriptor={beatapiDescriptor} />;
}
