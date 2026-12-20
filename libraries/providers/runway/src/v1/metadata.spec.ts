import { describe, it, expect } from 'vitest';
import { metadata } from './metadata';

// metadata.ts is regenerated from apps/frontend/src/components/media-tools/runway/descriptor.ts.
// Runway retired Gen-3 Alpha Turbo (`gen3a_turbo`) on 2026-07-30: requests using that model
// identifier fail, so the studio catalog must not advertise it.
describe('runway metadata', () => {
  it('only advertises Runway models that are still served', () => {
    const ids = (metadata.mediaModels?.['image-to-video'] ?? []).map((model) => model.id);
    expect(ids).toContain('gen4_turbo');
    expect(ids).not.toContain('gen3a_turbo');
  });
});
