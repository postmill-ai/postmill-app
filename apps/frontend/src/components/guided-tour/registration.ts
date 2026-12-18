'use client';

import { useContext, useEffect } from 'react';
import { GuidedTourContext } from './provider';
import { GuidedTourRegistration } from './types';

export const useGuidedTourRegistration = (registration: GuidedTourRegistration) => {
  const { registerTour } = useContext(GuidedTourContext);
  const { definition, enabled, prepareReplay, onReplayClose } = registration;

  useEffect(
    () =>
      registerTour({
        definition,
        enabled,
        prepareReplay,
        onReplayClose,
      }),
    [definition, enabled, onReplayClose, prepareReplay, registerTour]
  );
};
