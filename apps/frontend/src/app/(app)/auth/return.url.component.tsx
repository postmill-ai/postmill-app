'use client';
import { storageGet, storageRemove, storageSet } from '@postmill-ai/frontend/lib/safe-storage';
import { sameOriginPath } from '@postmill-ai/frontend/lib/return-url';

import { useSearchParams } from 'next/navigation';
import { FC, useCallback, useEffect } from 'react';
const ReturnUrlComponent: FC = () => {
  const params = useSearchParams();
  const url = params.get('returnUrl');
  useEffect(() => {
    // Only a same-origin destination is parked (and it is stored as a path so
    // an absolute URL on our origin never leaks the origin into the value).
    // Without a valid one an already-parked destination is left alone: moving
    // between auth pages must not drop the page the visitor originally wanted.
    const destination = sameOriginPath(url, window.location.origin);
    if (destination) {
      storageSet('local', 'returnUrl', destination);
    }
  }, [url]);
  return null;
};
export const useReturnUrl = () => {
  return {
    getAndClear: useCallback(() => {
      const data = storageGet('local', 'returnUrl');
      storageRemove('local', 'returnUrl');
      return data;
    }, []),
  };
};
export default ReturnUrlComponent;
