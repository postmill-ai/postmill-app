'use client';

import { ComponentProps, FC } from 'react';
import { SafeContent } from '@postmill-ai/frontend/components/shared/safe-content';
import { highlightSocialTextHtml } from './social-text';

export const SocialTextContent: FC<ComponentProps<typeof SafeContent>> = (
  props,
) => {
  return <SafeContent {...props} transform={highlightSocialTextHtml} />;
};
