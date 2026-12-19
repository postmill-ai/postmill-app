import { describe, expect, it } from 'vitest';
import {
  orgPortabilityDomainNames,
  orgPortabilityImportOrder,
  orgPortabilityModelNames,
} from './org-portability.domains';
import { ORG_PORTABILITY_IGNORED_LEGACY_DOMAINS } from './org-portability.types';

describe('organization portability domains', () => {
  it('does not export or import Template Store submission runtime state', () => {
    expect(orgPortabilityModelNames()).not.toContain('TemplateStoreSubmission');
    expect(orgPortabilityDomainNames()).not.toContain('TemplateStoreSubmission');
    expect(orgPortabilityImportOrder()).not.toContain('TemplateStoreSubmission');
  });

  it('still includes the design documents that submissions reference', () => {
    expect(orgPortabilityModelNames()).toContain('Design');
    expect(orgPortabilityImportOrder()).toContain('Design');
  });

  it('does not export or import organization Template Store OAuth pairings', () => {
    expect(orgPortabilityModelNames()).not.toContain('TemplateStorePairing');
    expect(orgPortabilityDomainNames()).not.toContain('TemplateStorePairing');
    expect(ORG_PORTABILITY_IGNORED_LEGACY_DOMAINS).toContain('TemplateStorePairing');
  });

  it('round-trips per-recipient notification delivery state', () => {
    expect(orgPortabilityDomainNames()).toContain('notificationDelivery');
  });
});
