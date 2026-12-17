import { describe, it, expect } from 'vitest';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import { getEnforcedSafeZones } from '@postmill-ai/nestjs-libraries/media/designer-doc/safe-zones';
import type { DesignerOutput } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import {
  SYSTEM_DESIGN_TEMPLATES,
  DEMO_DESIGNS,
  DEMO_DESIGN_NAMES,
} from './designer-seed-docs';

// DesignerDocService has a no-arg constructor — its validate/validateStrict are
// pure schema checks, so we can exercise the real validator directly.
const svc = new DesignerDocService();

const allDocs = [
  ...SYSTEM_DESIGN_TEMPLATES.map((t) => ({ label: `template "${t.name}"`, doc: t.doc })),
  ...DEMO_DESIGNS.map((d) => ({ label: `demo design "${d.name}"`, doc: d.doc })),
];

describe('designer seed docs', () => {
  it.each(allDocs)('$label passes strict validation and renders in-bounds', ({ doc }) => {
    // validateStrict is the strongest guarantee: no unknown keys, every
    // required element field present, all numerics in range. Passing strict
    // implies passing the lenient create/apply path the app actually uses.
    expect(() => svc.validateStrict(doc)).not.toThrow();

    const out = svc.validate(doc).outputs[0] as { width: number; height: number };
    expect(out.width).toBeGreaterThan(0);
    expect(out.height).toBeGreaterThan(0);
  });

  it('keeps the Announcement Story CTA above the platform CTA Bar', () => {
    const template = SYSTEM_DESIGN_TEMPLATES.find((candidate) =>
      candidate.name === 'Announcement — Instagram Story'
    )!;
    const output = template.doc.outputs[0] as DesignerOutput;
    const zones = getEnforcedSafeZones(output.formatId, output.width, output.height)
      .filter((zone) => zone.kind === 'obstruction');

    for (const id of ['r-cta', 't-cta']) {
      const element = output.children.find((candidate) => candidate.id === id)!;
      for (const zone of zones) {
        const intersects = element.x < zone.x + zone.width &&
          element.x + element.width > zone.x &&
          element.y < zone.y + zone.height &&
          element.y + element.height > zone.y;
        expect(intersects, `${id} intersects ${zone.label}`).toBe(false);
      }
    }
  });

  it('system template names are unique (idempotent upsert key)', () => {
    const names = SYSTEM_DESIGN_TEMPLATES.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('every demo design is reset-findable via DEMO_DESIGN_NAMES (unique, in sync)', () => {
    // Display names are clean (no "Demo:" prefix) — the seeder's reset and
    // idempotency both key on this exact-name list, so it must cover every
    // demo design and contain no duplicates.
    expect(DEMO_DESIGN_NAMES).toEqual(DEMO_DESIGNS.map((d) => d.name));
    expect(new Set(DEMO_DESIGN_NAMES).size).toBe(DEMO_DESIGN_NAMES.length);
  });
});
