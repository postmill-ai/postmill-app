export const INSIGHTS_SECTIONS = [
  'best-time',
  'recommendations',
  'content',
  'alerts',
  'health',
] as const;

export type InsightsSection = (typeof INSIGHTS_SECTIONS)[number];
export type InsightsContentStatus = 'content' | 'empty' | 'error';
