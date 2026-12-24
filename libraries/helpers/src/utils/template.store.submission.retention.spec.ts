import { describe, expect, it } from 'vitest';
import {
  TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS,
  templateStoreSubmissionExpiryMs,
  templateStoreSubmissionRetentionLabel,
} from './template.store.submission.retention';

describe('template store submission retention', () => {
  it('uses seven days for image and other submission modes', () => {
    expect(templateStoreSubmissionExpiryMs('image')).toBe(
      TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image * 24 * 3600 * 1000,
    );
    expect(templateStoreSubmissionExpiryMs('unknown')).toBe(
      templateStoreSubmissionExpiryMs('image'),
    );
  });

  it('uses 35 days for video submissions', () => {
    expect(templateStoreSubmissionExpiryMs('video')).toBe(
      TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video * 24 * 3600 * 1000,
    );
  });

  it('pluralizes the backend retention label for each window', () => {
    expect(templateStoreSubmissionRetentionLabel(1, 2)).toBe(
      '1 day (2 days for video submissions)',
    );
    expect(templateStoreSubmissionRetentionLabel(2, 1)).toBe(
      '2 days (1 day for video submissions)',
    );
  });
});
