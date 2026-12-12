import { describe, expect, it } from 'vitest';
import {
  orgPortabilityDomainNames,
  orgPortabilityModelNames,
} from './org-portability.domains';
import { ORG_PORTABILITY_IGNORED_LEGACY_DOMAINS } from './org-portability.types';

describe('organization portability domains', () => {
  it('does not export or import organization Template Store OAuth pairings', () => {
    expect(orgPortabilityModelNames()).not.toContain('TemplateStorePairing');
    expect(orgPortabilityDomainNames()).not.toContain('TemplateStorePairing');
    expect(ORG_PORTABILITY_IGNORED_LEGACY_DOMAINS).toContain('TemplateStorePairing');
  });
});
