'use client';

import { ComponentProps, FC, useMemo } from 'react';
import { SafeContent } from '@postmill-ai/frontend/components/shared/safe-content';
import { highlightSocialTextHtml } from './social-text';

export const SocialTextContent: FC<ComponentProps<typeof SafeContent>> = (
  props
) => {
  const content = useMemo(
    () => highlightSocialTextHtml(props.content),
    [props.content]
  );

  return <SafeContent {...props} content={content} />;
};
