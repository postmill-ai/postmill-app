import { describe, expect, it } from 'vitest';
import {
  orgPortabilityDomainNames,
  orgPortabilityImportOrder,
  orgPortabilityModelNames,
} from './org-portability.domains';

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
});
