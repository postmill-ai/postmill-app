export interface GuidedTourStep {
  id: string;
  target: string;
  titleKey: string;
  title: string;
  descriptionKey: string;
  description: string;
}

export interface GuidedTourDefinition {
  id: string;
  path: string;
  version: number;
  steps: GuidedTourStep[];
}

export interface GuidedTourRegistration {
  definition: GuidedTourDefinition;
  enabled: boolean;
  prepareReplay?: () => void;
  onReplayClose?: () => void;
}

export interface GuidedTourPreferences {
  disabled: boolean;
  seen: string[];
}

export const guidedTourSeenId = (definition: GuidedTourDefinition) =>
  `${definition.id}:v${definition.version}`;
