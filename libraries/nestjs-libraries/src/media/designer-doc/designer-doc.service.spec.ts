import { describe, it, expect } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { DesignerDocService } from './designer-doc.service';
import { createBlankDoc } from './designer-doc.migrate';
import { DesignerDocOpError } from './designer-doc.errors';

const makeService = () => new DesignerDocService();

const minimalImageElement = {
  type: 'text' as const,
  x: 0,
  y: 0,
  width: 100,
  height: 50,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  text: 'Hello',
};

describe('DesignerDocService', () => {
  it('validates and clamps a legacy doc leniently', () => {
    const service = makeService();
    const raw = {
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-1',
          formatId: 'custom',
          name: 'Custom',
          width: 999999,
          height: 1080,
          background: '#ffffff',
          children: [
            {
              id: 'el-1',
              type: 'text',
              x: 0,
              y: 0,
              width: 100,
              height: 50,
              rotation: 0,
              opacity: 2,
              locked: false,
              hidden: false,
            },
          ],
        },
      ],
    };
    const doc = service.validate(raw);
    expect(doc.outputs[0].width).toBe(16384);
    expect(doc.outputs[0].children[0].opacity).toBe(1);
  });

  it('applies addOutput and creates a new image output', () => {
    const service = makeService();
    const doc = createBlankDoc();
    const result = service.applyOps(doc, [
      {
        op: 'addOutput',
        preset: {
          formatId: 'instagram-portrait',
          name: 'Instagram Portrait',
          width: 1080,
          height: 1350,
        },
      },
    ]);
    expect(result.outputs).toHaveLength(2);
    const added = result.outputs[1] as any;
    expect(added.width).toBe(1080);
    expect(added.height).toBe(1350);
    expect(added.formatId).toBe('instagram-portrait');
    expect(added.id).toMatch(/^out-[0-9a-f-]{36}$/i);
  });

  it('applies addElement and assigns ids/originId', () => {
    const service = makeService();
    const doc = createBlankDoc();
    const result = service.applyOps(doc, [
      {
        op: 'addElement',
        outputIndex: 0,
        element: minimalImageElement,
      },
    ]);
    const el = (result.outputs[0] as any).children[0];
    expect(el.id).toMatch(/^el-[0-9a-f-]{36}$/i);
    expect(el.originId).toBe(el.id);
    expect(el.text).toBe('Hello');
  });

  it('applies updateElement patch and preserves type/id', () => {
    const service = makeService();
    let doc = createBlankDoc();
    doc = service.applyOps(doc, [
      {
        op: 'addElement',
        outputIndex: 0,
        element: minimalImageElement,
      },
    ]);
    const id = (doc.outputs[0] as any).children[0].id;
    const result = service.applyOps(doc, [
      {
        op: 'updateElement',
        outputIndex: 0,
        elementId: id,
        patch: { text: 'World', autoFit: true, autoFitMinFontSize: 8 },
      },
    ]);
    const el = (result.outputs[0] as any).children[0];
    expect(el.text).toBe('World');
    expect(el.autoFit).toBe(true);
    expect(el.autoFitMinFontSize).toBe(8);
    expect(el.type).toBe('text');
    expect(el.id).toBe(id);
  });

  it('rejects updateElement patch containing id/originId/type', () => {
    const service = makeService();
    const doc = createBlankDoc();
    const result = service.applyOps.safeParse?.(doc, [
      {
        op: 'updateElement',
        outputIndex: 0,
        elementId: 'el-1',
        patch: { id: 'new-id' },
      },
    ] as any);
    // applyOps does not expose safeParse; it throws on bad ops.
    expect(() =>
      service.applyOps(doc, [
        {
          op: 'updateElement',
          outputIndex: 0,
          elementId: 'el-1',
          patch: { id: 'new-id' },
        } as any,
      ])
    ).toThrow();
  });

  it('assigns ids on a video output clip', () => {
    const service = makeService();
    const doc = {
      version: 2,
      mode: 'video' as const,
      outputs: [
        {
          formatId: 'reels',
          name: 'Reels',
          width: 1080,
          height: 1920,
          fps: 30,
          durationMs: 10000,
          tracks: [
            {
              type: 'video' as const,
              clips: [{ startMs: 0, endMs: 10000 } as any],
            },
          ],
        },
      ],
    };
    const result = service.assignIdsAndNormalize(doc as any);
    const clip = (result.outputs[0] as any).tracks[0].clips[0];
    expect(clip.id).toMatch(/^clip-[0-9a-f-]{36}$/i);
    expect(clip.originId).toBe(clip.id);
  });

  it('re-mints nested group parent references on every page and output', () => {
    const service = makeService();
    const group = (id: string, name: string, parentId?: string) => ({
      id, originId: id, type: 'group', name, parentId,
      x: 0, y: 0, width: 0, height: 0,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    const leaf = (id: string, name: string, parentId: string) => ({
      id, originId: id, type: 'image', name, parentId,
      x: 12, y: 24, width: 100, height: 80,
      rotation: 3, opacity: 0.9, locked: false, hidden: false,
      src: 'data:image/png;base64,aa', maskSrc: 'data:image/png;base64,bb',
      styles: [{ type: 'drop-shadow', angle: 45, distance: 4, useGlobalLight: true }],
      symbolId: 'symbol-1', symbolOverrides: { 'symbol-text': { text: 'Kept' } },
    });
    const doc: any = {
      mode: 'image',
      outputs: [
        {
          id: 'out-1', originId: 'out-1', children: [
            group('outer-1', 'Outer'), group('inner-1', 'Inner', 'outer-1'),
            leaf('leaf-1', 'Leaf', 'inner-1'),
          ],
          pages: [{ id: 'page-2', children: [group('page-group', 'Page group'), leaf('page-leaf', 'Page leaf', 'page-group')] }],
        },
        { id: 'out-2', originId: 'out-2', children: [group('other-group', 'Other group'), leaf('other-leaf', 'Other leaf', 'other-group')] },
      ],
    };

    const result = service.assignIdsAndNormalize(service.stripIds(doc));
    const firstChildren = result.outputs[0].children;
    const outer = firstChildren.find((el: any) => el.name === 'Outer');
    const inner = firstChildren.find((el: any) => el.name === 'Inner');
    const first = firstChildren.find((el: any) => el.name === 'Leaf');
    expect(inner.parentId).toBe(outer.id);
    expect(first.parentId).toBe(inner.id);
    expect(inner.id).not.toBe('inner-1');
    expect(first).toMatchObject({
      x: 12, y: 24, width: 100, height: 80, rotation: 3,
      maskSrc: 'data:image/png;base64,bb', symbolId: 'symbol-1',
      styles: [{ type: 'drop-shadow', angle: 45, distance: 4, useGlobalLight: true }],
      symbolOverrides: { 'symbol-text': { text: 'Kept' } },
    });
    expect(first.id).not.toBe('leaf-1');
    for (const el of firstChildren) expect(el.originId).toBe(el.id);

    const assertSingleGroup = (children: any[], groupName: string, leafName: string) => {
      const groupEl = children.find((el) => el.name === groupName);
      const leafEl = children.find((el) => el.name === leafName);
      expect(leafEl.parentId).toBe(groupEl.id);
      for (const el of children) expect(el.originId).toBe(el.id);
    };
    assertSingleGroup(result.outputs[0].pages[0].children, 'Page group', 'Page leaf');
    assertSingleGroup(result.outputs[1].children, 'Other group', 'Other leaf');
    expect(result.outputs.map((out: any) => out.id)).not.toEqual(['out-1', 'out-2']);
  });

  it('throws DesignerDocOpError for image-only op on video output', () => {
    const service = makeService();
    const doc = {
      version: 2,
      mode: 'video' as const,
      outputs: [
        {
          id: 'out-v1',
          formatId: 'reels',
          name: 'Reels',
          width: 1080,
          height: 1920,
          fps: 30,
          durationMs: 10000,
          tracks: [{ id: 'trk-1', type: 'video' as const, clips: [] }],
        },
      ],
    };
    expect(() =>
      service.applyOps(doc, [
        {
          op: 'placeImage',
          outputIndex: 0,
          src: 'https://example.com/a.png',
        },
      ])
    ).toThrow(DesignerDocOpError);
  });

  it('throws DesignerDocOpError for out-of-range outputIndex', () => {
    const service = makeService();
    const doc = createBlankDoc();
    expect(() =>
      service.applyOps(doc, [
        {
          op: 'addElement',
          outputIndex: 5,
          element: minimalImageElement,
        },
      ])
    ).toThrow(DesignerDocOpError);
  });

  it('throws BadRequestException for a bad field value in an op', () => {
    const service = makeService();
    const doc = createBlankDoc();
    expect(() =>
      service.applyOps(doc, [
        {
          op: 'placeImage',
          outputIndex: 0,
          src: 'not-a-url',
        } as any,
      ])
    ).toThrow(BadRequestException);
  });

  it('throws BadRequestException for too many ops', () => {
    const service = makeService();
    const doc = createBlankDoc();
    const ops = Array(201).fill({
      op: 'removeOutput',
      outputIndex: 0,
    });
    expect(() => service.applyOps(doc, ops as any)).toThrow(
      BadRequestException
    );
  });

  it('a lenient base with passthrough keys survives applyOps', () => {
    const service = makeService();
    const doc = service.validate({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-1',
          formatId: 'custom',
          name: 'Custom',
          width: 100,
          height: 100,
          background: '#ffffff',
          children: [],
          _legacyKey: 'keep-me',
        },
      ],
    });
    const result = service.applyOps(doc, [
      { op: 'addElement', outputIndex: 0, element: minimalImageElement },
    ]);
    expect((result.outputs[0] as any)._legacyKey).toBe('keep-me');
  });

  it('buildPlaceImageOp constructs a valid op', () => {
    const service = makeService();
    const op = service.buildPlaceImageOp({
      outputIndex: 0,
      src: 'http://localhost:3000/uploads/test.png',
      fileId: 'file-1',
    });
    expect(op.op).toBe('placeImage');
    expect(op.src).toBe('http://localhost:3000/uploads/test.png');
    expect(op.fileId).toBe('file-1');
  });

  it('addOutput seeds children and copies the primary background', () => {
    const service = makeService();
    const doc = service.validate({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-primary',
          formatId: 'custom',
          name: 'Primary',
          width: 1080,
          height: 1080,
          background: '#ffcc00',
          children: [
            {
              id: 'el-1',
              type: 'text',
              x: 490,
              y: 490,
              width: 100,
              height: 50,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              text: 'Hello',
              originId: 'slot-1',
            },
          ],
        },
      ],
    });

    const result = service.applyOps(doc, [
      {
        op: 'addOutput',
        preset: {
          formatId: 'custom',
          name: 'Half size',
          width: 540,
          height: 540,
        },
      },
    ]);

    expect(result.outputs).toHaveLength(2);
    const added = result.outputs[1] as any;
    expect(added.background).toBe('#ffcc00');
    expect(added.children).toHaveLength(1);
    expect(added.children[0].text).toBe('Hello');
    expect(added.children[0].originId).toBe('slot-1');
    // 540x540 = 0.5x scale; centered element stays centered.
    expect(added.children[0].width).toBe(50);
    expect(added.children[0].x).toBe(245);
    expect(added.children[0].y).toBe(257.5);
  });

  it('addOutput seeds a grouped CTA pair through one shared anchor', () => {
    const service = makeService();
    const doc = service.validate({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-primary',
          formatId: 'custom',
          name: 'Primary',
          width: 1080,
          height: 1080,
          background: '#ffffff',
          children: [
            {
              id: 'el-bar',
              type: 'shape',
              shape: 'rect',
              x: 400,
              y: 564,
              width: 280,
              height: 6,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              fill: '#8A6D3B',
              groupId: 'cta',
              originId: 'cta-underline',
            },
            {
              id: 'el-label',
              type: 'text',
              x: 400,
              y: 500,
              width: 280,
              height: 60,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              text: 'Shop now',
              fontSize: 40,
              groupId: 'cta',
              originId: 'cta',
            },
          ],
        },
      ],
    });

    const result = service.applyOps(doc, [
      {
        op: 'addOutput',
        preset: {
          formatId: 'ig-story',
          name: 'Story',
          width: 1080,
          height: 1920,
        },
      },
    ]);

    const added = result.outputs[1] as any;
    const bar = added.children.find((el: any) => el.originId === 'cta-underline');
    const label = added.children.find((el: any) => el.originId === 'cta');
    // Individually derived anchors would split the pair (the bar would land
    // ~37px off the label); the shared group anchor keeps the source offset,
    // re-fit at the pair's content scale (the story's 4/3 type basis, each
    // member rounding independently: the 64px offset becomes 86).
    expect(bar.y - label.y).toBe(86);
    expect(bar.x - label.x).toBe(0);
  });

  it('keeps a blank-id badge folder centered through setDoc and addOutput in one batch', () => {
    const service = makeService();
    const result = service.applyOps(createBlankDoc(), [{
      op: 'setDoc',
      doc: {
        version: 14,
        mode: 'image',
        outputs: [{
          id: 'primary', formatId: 'custom', name: 'Primary', width: 1080, height: 1080,
          background: '#ffffff',
          children: [{
            id: 'badge-folder', originId: 'badge-folder', type: 'group', groupId: 'badge',
            x: 0, y: 0, width: 0, height: 0,
            rotation: 0, opacity: 1, locked: false, hidden: false,
          }, {
            id: '', originId: 'badge-bg', type: 'shape', shape: 'rect', parentId: 'badge-folder', groupId: 'badge',
            x: 60, y: 54, width: 91, height: 52,
            rotation: 0, opacity: 1, locked: false, hidden: false,
          }, {
            id: '', originId: 'badge', type: 'text', text: 'NEW', fontSize: 20,
            parentId: 'badge-folder', groupId: 'badge', x: 73, y: 60, width: 65, height: 40,
            rotation: 0, opacity: 1, locked: false, hidden: false,
          }, {
            ...minimalImageElement, id: '', originId: 'headline', text: 'Separate blank-id content',
            x: 200, y: 300, width: 400, height: 80,
          }],
        }],
      },
    }, {
      op: 'addOutput',
      preset: { formatId: 'x-post', name: 'Wide', width: 1200, height: 675 },
    }]);
    const added = result.outputs[1] as any;
    const chip = added.children.find((el: any) => el.originId === 'badge-bg');
    const badgeLabel = added.children.find((el: any) => el.originId === 'badge');
    const chipCenter = chip.x + chip.width / 2;
    const labelCenter = badgeLabel.x + badgeLabel.width / 2;

    expect(Math.abs(labelCenter - chipCenter)).toBeLessThanOrEqual(1);
    expect(added.children.some((el: any) => el.text === 'Separate blank-id content')).toBe(true);
  });

  it.each([true, false])('addOutput remaps nested parents and clones every page (linked=%s)', (linkContent) => {
    const service = makeService();
    const group = (id: string, parentId?: string, groupId?: string) => ({
      id, originId: `origin-${id}`, type: 'group', parentId, groupId,
      x: 0, y: 0, width: 0, height: 0,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    const rawDoc = {
      version: 13,
      mode: 'image',
      outputs: [{
        id: 'primary', formatId: 'custom', name: 'Primary', width: 400, height: 400, background: '#ffffff',
        children: [
          group('outer', undefined, 'outer-move'),
          group('inner', 'outer', 'inner-move'),
          {
            id: 'logo', originId: 'origin-logo', type: 'image', parentId: 'inner', groupId: 'inner-move',
            x: 20, y: 30, width: 80, height: 40, rotation: 0, opacity: 1, locked: false, hidden: false,
            src: '/uploads/logo.png', crop: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
          },
          {
            ...minimalImageElement, id: 'copy', originId: 'origin-copy', parentId: 'outer', groupId: 'outer-move',
            x: 40, y: 320, width: 300, height: 50, text: 'Primary source',
          },
        ],
        pages: [{
          id: 'page-two',
          children: [
            group('page-group', undefined, 'page-move'),
            {
              ...minimalImageElement, id: 'page-copy', originId: 'origin-page-copy',
              parentId: 'page-group', groupId: 'page-move', text: 'Page two',
            },
          ],
        }],
      }, {
        id: 'other', formatId: 'custom', name: 'Other', width: 400, height: 400, background: '#ffffff',
        children: [{ ...minimalImageElement, id: 'other-copy', text: 'Do not clone this output' }],
      }],
    };
    const doc = service.validate(rawDoc);
    const sourceOrigins = new Set([
      ...doc.outputs[0].children,
      ...(doc.outputs[0].pages?.flatMap((page) => page.children) || []),
    ].map((el) => el.originId));

    const result = service.applyOps(doc, [{
      op: 'addOutput',
      preset: { formatId: 'custom-tall', name: 'Clone', width: 300, height: 500 },
      linkContent,
    }]);
    const added = result.outputs[2] as any;
    expect(added.children.map((el: any) => el.type)).toEqual(['group', 'group', 'image', 'text']);
    expect(added.children.some((el: any) => el.text === 'Do not clone this output')).toBe(false);
    expect(added.pages).toHaveLength(1);
    const outer = added.children.find((el: any) => el.type === 'group' && !el.parentId);
    const inner = added.children.find((el: any) => el.type === 'group' && el.parentId);
    const logo = added.children.find((el: any) => el.type === 'image');
    expect(inner.parentId).toBe(outer.id);
    expect(logo.parentId).toBe(inner.id);
    expect(logo.crop).toEqual({ x: 0.1, y: 0.1, width: 0.8, height: 0.8 });
    for (const page of [added.children, added.pages[0].children]) {
      const ids = new Set(page.map((el: any) => el.id));
      for (const el of page) {
        expect(ids.has(el.id)).toBe(true);
        if (el.parentId) expect(ids.has(el.parentId)).toBe(true);
        expect(el.originId).toBeTruthy();
        if (!linkContent) expect(sourceOrigins.has(el.originId)).toBe(false);
      }
    }
    const pageGroup = added.pages[0].children.find((el: any) => el.type === 'group');
    const pageCopy = added.pages[0].children.find((el: any) => el.type === 'text');
    expect(pageCopy.parentId).toBe(pageGroup.id);
    if (linkContent) {
      expect(logo.originId).toBe('origin-logo');
      expect(pageCopy.originId).not.toBe('origin-page-copy');
    }
  });

  it('addOutput reflows panel contents against the panel, not the canvas', () => {
    const service = makeService();
    const doc = service.validate({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-primary',
          formatId: 'ig-post',
          name: 'Primary',
          width: 1080,
          height: 1080,
          background: '#ffffff',
          children: [
            {
              id: 'el-panel',
              type: 'shape',
              shape: 'rect',
              x: 0,
              y: 0,
              width: 497,
              height: 1080,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              fill: '#111111',
              originId: 'split-panel-bg',
            },
            {
              id: 'el-headline',
              type: 'text',
              x: 54,
              y: 415,
              width: 389,
              height: 225,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              text: 'Big launch',
              fontSize: 90,
              originId: 'headline',
            },
          ],
        },
      ],
    });

    const result = service.applyOps(doc, [
      {
        op: 'addOutput',
        preset: { formatId: 'x-post', name: 'X', width: 1200, height: 675 },
      },
    ]);

    const added = result.outputs[1] as any;
    const panel = added.children.find(
      (el: any) => el.originId === 'split-panel-bg'
    );
    const headline = added.children.find(
      (el: any) => el.originId === 'headline'
    );
    // The panel scales per-axis (497 → 552). Its copy used to take the uniform
    // ratio (389 → 243) and leave a 249px dead gutter against a 60px one.
    expect(panel.width).toBe(552);
    expect(headline.x).toBe(60);
    expect(panel.width - (headline.x + headline.width)).toBe(60);
  });

  it('addOutput re-derives an image background focal point for the new aspect', () => {
    const service = makeService();
    const doc = service.validate({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-primary',
          formatId: 'ig-post',
          name: 'Primary',
          width: 1080,
          height: 1080,
          background: '#000000',
          bg: {
            type: 'image',
            src: 'https://example.com/hero.png',
            focalPoint: { x: 0.5, y: 0.5 },
            subjectPoint: { x: 0.5, y: 0.3 },
            naturalWidth: 1024,
            naturalHeight: 1024,
          },
          children: [],
        },
      ],
    });

    const result = service.applyOps(doc, [
      {
        op: 'addOutput',
        preset: { formatId: 'x-post', name: 'X', width: 1200, height: 675 },
      },
    ]);

    // A full-bleed background is cover-cropped like an image element, so the
    // inherited 0.5 was computed for a square box and crops the wrong band.
    expect((result.outputs[1] as any).bg.focalPoint.y).toBeCloseTo(0.042857, 5);
    expect((result.outputs[0] as any).bg.focalPoint.y).toBe(0.5);
  });

  it('addOutput keeps alignment on the seeded copies', () => {
    const service = makeService();
    const doc = service.validate({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-primary',
          formatId: 'custom',
          name: 'Primary',
          width: 1080,
          height: 1080,
          background: '#ffffff',
          children: [
            {
              id: 'el-headline',
              type: 'text',
              x: 100,
              y: 200,
              width: 400,
              height: 120,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              text: 'Left aligned',
              fontSize: 48,
              align: 'left',
              verticalAlign: 'middle',
              originId: 'headline',
            },
          ],
        },
      ],
    });

    const result = service.applyOps(doc, [
      {
        op: 'addOutput',
        preset: {
          formatId: 'x-post',
          name: 'X',
          width: 1200,
          height: 675,
        },
      },
    ]);

    // Alignment is a linked design property — a seeded copy inherits it
    // verbatim (the composer re-asserts the same invariant on every pass).
    const seeded = (result.outputs[1] as any).children[0];
    expect(seeded.align).toBe('left');
    expect(seeded.verticalAlign).toBe('middle');
  });

  it('addOutput backfills originId on primary children when missing', () => {
    const service = makeService();
    const doc = service.validate({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-primary',
          formatId: 'custom',
          name: 'Primary',
          width: 100,
          height: 100,
          background: '#ffffff',
          children: [
            {
              id: 'el-1',
              type: 'text',
              x: 0,
              y: 0,
              width: 10,
              height: 10,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              text: 'A',
            },
          ],
        },
      ],
    });

    const result = service.applyOps(doc, [
      {
        op: 'addOutput',
        preset: {
          formatId: 'custom',
          name: 'Double',
          width: 200,
          height: 200,
        },
      },
    ]);

    const primary = result.outputs[0] as any;
    const added = result.outputs[1] as any;
    expect(primary.children[0].originId).toBeDefined();
    expect(added.children[0].originId).toBe(primary.children[0].originId);
  });

  it('shared-scope updateElement propagates non-geometry changes by originId', () => {
    const service = makeService();
    const doc = service.validate({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-1',
          formatId: 'custom',
          name: 'One',
          width: 100,
          height: 100,
          background: '#ffffff',
          children: [
            {
              id: 'el-1',
              type: 'text',
              x: 0,
              y: 0,
              width: 10,
              height: 10,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              text: 'A',
              originId: 'slot-1',
            },
          ],
        },
        {
          id: 'out-2',
          formatId: 'custom',
          name: 'Two',
          width: 100,
          height: 100,
          background: '#ffffff',
          children: [
            {
              id: 'el-2',
              type: 'text',
              x: 50,
              y: 50,
              width: 10,
              height: 10,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              text: 'A',
              originId: 'slot-1',
            },
          ],
        },
      ],
    });

    const result = service.applyOps(doc, [
      {
        op: 'updateElement',
        outputIndex: 0,
        elementId: 'el-1',
        patch: { text: 'Updated' },
        scope: 'shared',
      },
    ]);

    expect((result.outputs[0] as any).children[0].text).toBe('Updated');
    expect((result.outputs[1] as any).children[0].text).toBe('Updated');
  });

  it('shared-scope updateElement does not propagate geometry keys', () => {
    const service = makeService();
    const doc = service.validate({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-1',
          formatId: 'custom',
          name: 'One',
          width: 100,
          height: 100,
          background: '#ffffff',
          children: [
            {
              id: 'el-1',
              type: 'text',
              x: 0,
              y: 0,
              width: 10,
              height: 10,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              originId: 'slot-1',
            },
          ],
        },
        {
          id: 'out-2',
          formatId: 'custom',
          name: 'Two',
          width: 100,
          height: 100,
          background: '#ffffff',
          children: [
            {
              id: 'el-2',
              type: 'text',
              x: 50,
              y: 50,
              width: 10,
              height: 10,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              originId: 'slot-1',
            },
          ],
        },
      ],
    });

    const result = service.applyOps(doc, [
      {
        op: 'updateElement',
        outputIndex: 0,
        elementId: 'el-1',
        patch: { x: 99 },
        scope: 'shared',
      },
    ]);

    expect((result.outputs[0] as any).children[0].x).toBe(99);
    expect((result.outputs[1] as any).children[0].x).toBe(50);
  });

  it('unscoped updateElement stays format-only (back-compat default)', () => {
    const service = makeService();
    const doc = service.validate({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-1',
          formatId: 'custom',
          name: 'One',
          width: 100,
          height: 100,
          background: '#ffffff',
          children: [
            {
              id: 'el-1',
              type: 'text',
              x: 0,
              y: 0,
              width: 10,
              height: 10,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              text: 'A',
              originId: 'slot-1',
            },
          ],
        },
        {
          id: 'out-2',
          formatId: 'custom',
          name: 'Two',
          width: 100,
          height: 100,
          background: '#ffffff',
          children: [
            {
              id: 'el-2',
              type: 'text',
              x: 50,
              y: 50,
              width: 10,
              height: 10,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              text: 'A',
              originId: 'slot-1',
            },
          ],
        },
      ],
    });

    // No `scope` — the pre-scope contract: only the addressed element changes,
    // a linked copy (same originId) on another output must stay untouched.
    const result = service.applyOps(doc, [
      {
        op: 'updateElement',
        outputIndex: 0,
        elementId: 'el-1',
        patch: { text: 'Updated' },
      },
    ]);

    expect((result.outputs[0] as any).children[0].text).toBe('Updated');
    expect((result.outputs[1] as any).children[0].text).toBe('A');
  });

  it('addOutput after removing every output appends an unseeded canvas', () => {
    const service = makeService();
    const doc = service.validate({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-1',
          formatId: 'custom',
          name: 'Only',
          width: 100,
          height: 100,
          background: '#ffcc00',
          children: [{ id: 'el-1', ...minimalImageElement }],
        },
      ],
    });

    // Previously-valid sequence: empty the doc, then add — nothing to seed.
    const result = service.applyOps(doc, [
      { op: 'removeOutput', outputIndex: 0 },
      {
        op: 'addOutput',
        preset: { formatId: 'custom', name: 'Fresh', width: 200, height: 200 },
      },
    ]);

    expect(result.outputs).toHaveLength(1);
    const added = result.outputs[0] as any;
    expect(added.background).toBe('#ffffff');
    expect(added.children).toHaveLength(0);
  });

  it('addOutput with seed:false appends an empty linked white canvas without copying content', () => {
    const service = makeService();
    const doc = service.validate({
      version: 2,
      mode: 'image',
      outputs: [
        {
          id: 'out-primary',
          formatId: 'custom',
          name: 'Primary',
          width: 100,
          height: 100,
          background: '#ffcc00',
          children: [{ id: 'el-1', ...minimalImageElement }],
        },
      ],
    });

    const result = service.applyOps(doc, [
      {
        op: 'addOutput',
        preset: { formatId: 'custom', name: 'Blank', width: 200, height: 200 },
        seed: false,
      },
    ]);

    expect(result.outputs).toHaveLength(2);
    const primary = result.outputs[0] as any;
    const added = result.outputs[1] as any;
    // Pre-seeding semantics: no children copied, no background inherited,
    // and no fresh-UUID originId backfill on the primary output (the
    // normalize pass still defaults originId to the element id). The new
    // canvas remains linked unless linkContent is explicitly false.
    expect(added.background).toBe('#ffffff');
    expect(added.children).toHaveLength(0);
    expect(primary.children[0].originId).toBe('el-1');
    expect(primary.contentLinkGroup).toBeDefined();
    expect(added.contentLinkGroup).toBe(primary.contentLinkGroup);
  });

  it('applies addPage and assigns a page id', () => {
    const service = makeService();
    const doc = createBlankDoc();
    const result = service.applyOps(doc, [
      { op: 'addPage', outputIndex: 0, name: 'Slide 2' },
    ]);
    const out = result.outputs[0] as any;
    expect(out.children).toHaveLength(0); // page 1 untouched
    expect(out.pages).toHaveLength(1);
    expect(out.pages[0].name).toBe('Slide 2');
    expect(out.pages[0].id).toMatch(/^pg-[0-9a-f-]{36}$/i);
    expect(out.pages[0].children).toEqual([]);
  });

  it('duplicatePage deep-clones with fresh element ids and originIds', () => {
    const service = makeService();
    let doc = createBlankDoc();
    doc = service.applyOps(doc, [
      { op: 'addElement', outputIndex: 0, element: minimalImageElement },
    ]);
    const source = (doc.outputs[0] as any).children[0];
    const result = service.applyOps(doc, [
      { op: 'duplicatePage', outputIndex: 0, pageNumber: 0 },
    ]);
    const out = result.outputs[0] as any;
    expect(out.pages).toHaveLength(1);
    const copyEl = out.pages[0].children[0];
    expect(copyEl.text).toBe('Hello');
    expect(copyEl.id).not.toBe(source.id);
    expect(copyEl.originId).not.toBe(source.originId);
  });

  it('removePage refuses page 1 and drops a later page', () => {
    const service = makeService();
    let doc = createBlankDoc();
    doc = service.applyOps(doc, [
      { op: 'addPage', outputIndex: 0 },
      { op: 'addPage', outputIndex: 0 },
    ]);
    expect(() =>
      service.applyOps(doc, [{ op: 'removePage', outputIndex: 0, pageNumber: 0 }])
    ).toThrow(DesignerDocOpError);
    const result = service.applyOps(doc, [
      { op: 'removePage', outputIndex: 0, pageNumber: 1 },
    ]);
    expect((result.outputs[0] as any).pages).toHaveLength(1);
  });

  it('reorderPage can move page 1 into the extras and back', () => {
    const service = makeService();
    let doc = createBlankDoc();
    doc = service.applyOps(doc, [
      { op: 'addElement', outputIndex: 0, element: minimalImageElement },
      { op: 'addPage', outputIndex: 0, name: 'Second' },
    ]);
    const firstChildren = (doc.outputs[0] as any).children;
    const result = service.applyOps(doc, [
      { op: 'reorderPage', outputIndex: 0, from: 0, to: 1 },
    ]);
    const out = result.outputs[0] as any;
    // The extras page moved onto the base slot; the old page 1's children now
    // live in pages[0].
    expect(out.children).toHaveLength(0);
    expect(out.pages[0].children[0].text).toBe('Hello');
    expect(out.pages[0].children[0].id).toBe(firstChildren[0].id);
  });

  it('page ops reject video outputs', () => {
    const service = makeService();
    const doc = service.validate({
      version: 5,
      mode: 'video',
      outputs: [
        {
          id: 'out-1',
          formatId: 'tiktok',
          name: 'TikTok',
          width: 1080,
          height: 1920,
          fps: 30,
          durationMs: 10000,
          tracks: [],
        },
      ],
    });
    expect(() =>
      service.applyOps(doc, [{ op: 'addPage', outputIndex: 0 }])
    ).toThrow(DesignerDocOpError);
  });

  const videoDoc = () =>
    makeService().validate({
      version: 5,
      mode: 'video',
      outputs: [
        {
          id: 'out-v1',
          formatId: 'custom-wide',
          name: 'Wide',
          width: 1920,
          height: 1080,
          fps: 30,
          durationMs: 10000,
          tracks: [
            {
              id: 'trk-1',
              type: 'text',
              clips: [
                {
                  id: 'clip-1',
                  startMs: 500,
                  endMs: 4000,
                  text: 'Headline',
                  x: 460,
                  y: 900,
                  width: 1000,
                  height: 140,
                  fontSize: 64,
                },
              ],
            },
          ],
        },
      ],
    });

  it('applies addOutput on a video doc: cloned variant, fresh ids, reflowed geometry', () => {
    const doc = videoDoc();
    const result = makeService().applyOps(doc, [
      {
        op: 'addOutput',
        preset: { formatId: 'custom-tall', name: 'Tall', width: 1080, height: 1920 },
      },
    ]);
    expect(result.outputs).toHaveLength(2);
    const added = result.outputs[1] as any;
    expect(added).toMatchObject({
      width: 1080,
      height: 1920,
      formatId: 'custom-tall',
      fps: 30,
      durationMs: 10000,
    });
    expect(added.id).toMatch(/^out-[0-9a-f-]{36}$/i);
    const clip = added.tracks[0].clips[0];
    const sourceClip = (result.outputs[0] as any).tracks[0].clips[0];
    expect(clip.id).not.toBe(sourceClip.id);
    expect(clip.originId).toBe(sourceClip.originId);
    expect(clip.startMs).toBe(500); // timing invariant
    expect(clip.y).not.toBe(900); // geometry reflowed
  });

  it('addOutput can clone static and video content without shared origins', () => {
    const service = makeService();
    const staticDoc = service.applyOps(createBlankDoc(), [
      { op: 'addElement', outputIndex: 0, element: minimalImageElement },
    ]);
    const staticResult = service.applyOps(staticDoc, [
      {
        op: 'addOutput',
        preset: { formatId: 'custom-tall', name: 'Tall', width: 1080, height: 1920 },
        linkContent: false,
      },
    ]);
    const sourceElement = (staticResult.outputs[0] as any).children[0];
    const copiedElement = (staticResult.outputs[1] as any).children[0];
    expect(staticResult.outputs[0].contentLinkGroup).toBeDefined();
    expect(staticResult.outputs[1].contentLinkGroup).toBeDefined();
    expect(staticResult.outputs[1].contentLinkGroup)
      .not.toBe(staticResult.outputs[0].contentLinkGroup);
    expect(copiedElement.id).not.toBe(sourceElement.id);
    expect(copiedElement.originId).toBe(copiedElement.id);
    expect(copiedElement.originId).not.toBe(sourceElement.originId);

    const videoResult = service.applyOps(videoDoc(), [
      {
        op: 'addOutput',
        preset: { formatId: 'custom-tall', name: 'Tall', width: 1080, height: 1920 },
        linkContent: false,
      },
    ]);
    const sourceClip = videoResult.outputs[0].tracks[0].clips[0];
    const copiedClip = videoResult.outputs[1].tracks[0].clips[0];
    expect(copiedClip.id).not.toBe(sourceClip.id);
    expect(copiedClip.originId).toBe(copiedClip.id);
    expect(copiedClip.originId).not.toBe(sourceClip.originId);
    expect(copiedClip.startMs).toBe(sourceClip.startMs);
  });

  it('linked addOutput inherits an independent primary group and backfills a legacy primary', () => {
    const service = makeService();
    const independentDoc = createBlankDoc();
    independentDoc.outputs[0].contentLinkGroup = 'independent-primary-group';
    const independentResult = service.applyOps(independentDoc, [
      {
        op: 'addOutput',
        preset: { formatId: 'custom-tall', name: 'Tall', width: 1080, height: 1920 },
      },
    ]);
    expect(independentResult.outputs.map((out) => out.contentLinkGroup)).toEqual([
      'independent-primary-group',
      'independent-primary-group',
    ]);

    const legacyDoc = createBlankDoc();
    legacyDoc.outputs[0].contentLinkGroup = undefined;
    const legacyResult = service.applyOps(legacyDoc, [
      {
        op: 'addOutput',
        preset: { formatId: 'custom-tall', name: 'Tall', width: 1080, height: 1920 },
      },
    ]);
    expect(legacyResult.outputs[0].contentLinkGroup).toBeDefined();
    expect(legacyResult.outputs[1].contentLinkGroup)
      .toBe(legacyResult.outputs[0].contentLinkGroup);
  });

  it('linked addOutput adopts a group already present on a shared-origin legacy sibling', () => {
    const service = makeService();
    const linkedDoc = service.applyOps(createBlankDoc(), [
      { op: 'addElement', outputIndex: 0, element: minimalImageElement },
      {
        op: 'addOutput',
        preset: { formatId: 'custom-tall', name: 'Tall', width: 1080, height: 1920 },
      },
    ]);
    const legacyPrimaryDoc = {
      ...linkedDoc,
      outputs: linkedDoc.outputs.map((out, index) => ({
        ...out,
        contentLinkGroup: index === 0 ? undefined : 'existing-linked-group',
      })),
    } as typeof linkedDoc;

    const result = service.applyOps(legacyPrimaryDoc, [
      {
        op: 'addOutput',
        preset: { formatId: 'custom-wide', name: 'Wide', width: 1920, height: 1080 },
      },
    ]);

    expect(result.outputs.map((out) => out.contentLinkGroup)).toEqual([
      'existing-linked-group',
      'existing-linked-group',
      'existing-linked-group',
    ]);
  });

  it.each([0, 1])(
    'linked addOutput leaves frozen legacy output %s unchanged',
    (frozenIndex) => {
      const service = makeService();
      const linkedDoc = service.applyOps(createBlankDoc(), [
        { op: 'addElement', outputIndex: 0, element: minimalImageElement },
        {
          op: 'addOutput',
          preset: { formatId: 'custom-tall', name: 'Linked', width: 1080, height: 1920 },
        },
      ]);
      const legacyDoc = {
        ...linkedDoc,
        outputs: linkedDoc.outputs.map((out, index) => ({
          ...out,
          contentLinkGroup: undefined,
          frozen: index === frozenIndex ? true : undefined,
        })),
      } as typeof linkedDoc;
      const frozenBefore = structuredClone(legacyDoc.outputs[frozenIndex]);

      const result = service.applyOps(legacyDoc, [
        {
          op: 'addOutput',
          preset: { formatId: 'custom-wide', name: 'Wide', width: 1920, height: 1080 },
        },
      ]);

      expect(result.outputs).toHaveLength(3);
      expect(result.outputs[frozenIndex]).toEqual(frozenBefore);
      const mutableIndex = frozenIndex === 0 ? 1 : 0;
      expect(result.outputs[2].contentLinkGroup).toBeDefined();
      expect(result.outputs[2].contentLinkGroup)
        .toBe(result.outputs[mutableIndex].contentLinkGroup);
    }
  );

  it('linked addOutput stamps an ungrouped legacy shared-origin sibling', () => {
    const service = makeService();
    const linkedDoc = service.applyOps(createBlankDoc(), [
      { op: 'addElement', outputIndex: 0, element: minimalImageElement },
      {
        op: 'addOutput',
        preset: { formatId: 'custom-tall', name: 'Linked', width: 1080, height: 1920 },
      },
    ]);
    const legacyDoc = {
      ...linkedDoc,
      outputs: linkedDoc.outputs.map((out) => ({ ...out, contentLinkGroup: undefined })),
    } as typeof linkedDoc;

    const result = service.applyOps(legacyDoc, [
      {
        op: 'addOutput',
        preset: { formatId: 'custom-wide', name: 'Wide', width: 1920, height: 1080 },
      },
    ]);
    const groups = result.outputs.map((out) => out.contentLinkGroup);

    expect(groups[0]).toBeDefined();
    expect(groups).toEqual([groups[0], groups[0], groups[0]]);
  });

  it('stripIds preserves linked groups before shared origins are re-minted', () => {
    const service = makeService();
    const linkedDoc = service.applyOps(createBlankDoc(), [
      { op: 'addElement', outputIndex: 0, element: minimalImageElement },
      {
        op: 'addOutput',
        preset: { formatId: 'custom-tall', name: 'Tall', width: 1080, height: 1920 },
      },
    ]);
    const group = linkedDoc.outputs[0].contentLinkGroup;
    expect(group).toBeDefined();
    expect(linkedDoc.outputs[1].contentLinkGroup).toBe(group);

    const instantiated = service.assignIdsAndNormalize(service.stripIds(linkedDoc));
    expect(instantiated.outputs.map((out) => out.contentLinkGroup)).toEqual([group, group]);
    expect(instantiated.outputs[0].children[0].originId)
      .not.toBe(instantiated.outputs[1].children[0].originId);

    const legacyLinkedDoc = {
      ...linkedDoc,
      outputs: linkedDoc.outputs.map((out) => ({ ...out, contentLinkGroup: undefined })),
    } as typeof linkedDoc;
    const legacyInstantiated = service.assignIdsAndNormalize(service.stripIds(legacyLinkedDoc));
    expect(legacyInstantiated.outputs[0].contentLinkGroup).toBeDefined();
    expect(legacyInstantiated.outputs[1].contentLinkGroup)
      .toBe(legacyInstantiated.outputs[0].contentLinkGroup);
    expect(legacyInstantiated.outputs[0].children[0].originId)
      .not.toBe(legacyInstantiated.outputs[1].children[0].originId);
  });

  it.each([true, false])(
    'stripIds keeps independent outputs separate when explicit groups are present: %s',
    (keepGroups) => {
      const service = makeService();
      const doc = service.applyOps(createBlankDoc(), [
        { op: 'addElement', outputIndex: 0, element: minimalImageElement },
        {
          op: 'addOutput',
          preset: { formatId: 'custom-tall', name: 'Linked', width: 1080, height: 1920 },
        },
        {
          op: 'addOutput',
          preset: { formatId: 'custom-wide', name: 'Independent', width: 1920, height: 1080 },
          linkContent: false,
        },
      ]);
      const input = keepGroups ? doc : {
        ...doc,
        outputs: doc.outputs.map((out) => ({ ...out, contentLinkGroup: undefined })),
      } as typeof doc;

      const result = service.assignIdsAndNormalize(service.stripIds(input));
      const groups = result.outputs.map((out) => out.contentLinkGroup);

      expect(groups.every(Boolean)).toBe(true);
      expect(groups[1]).toBe(groups[0]);
      expect(groups[2]).not.toBe(groups[0]);
    }
  );

  it.each(['one', 'both'])(
    'stripIds preserves the legacy empty-format fallback with %s empty output(s)',
    (emptyOutputs) => {
      const service = makeService();
      const linkedDoc = service.applyOps(createBlankDoc(), [
        { op: 'addElement', outputIndex: 0, element: minimalImageElement },
        {
          op: 'addOutput',
          preset: { formatId: 'custom-tall', name: 'Linked', width: 1080, height: 1920 },
        },
      ]);
      const legacyDoc = {
        ...linkedDoc,
        outputs: linkedDoc.outputs.map((out, index) => ({
          ...out,
          contentLinkGroup: undefined,
          children: index === 1 || emptyOutputs === 'both' ? [] : out.children,
        })),
      } as typeof linkedDoc;

      const result = service.assignIdsAndNormalize(service.stripIds(legacyDoc));
      const groups = result.outputs.map((out) => out.contentLinkGroup);

      expect(groups[0]).toBeDefined();
      expect(groups[1]).toBe(groups[0]);
    }
  );

  it('addOutput with seed:false on a video doc appends an empty timeline', () => {
    const doc = videoDoc();
    const result = makeService().applyOps(doc, [
      {
        op: 'addOutput',
        preset: { formatId: 'custom-tall', name: 'Tall', width: 1080, height: 1920 },
        seed: false,
      },
    ]);
    const added = result.outputs[1] as any;
    expect(added.tracks).toEqual([]);
    // No cross-output linking seeded — the normalize pass only defaults
    // originId to the clip's own id (its long-standing behavior).
    const srcClip = (result.outputs[0] as any).tracks[0].clips[0];
    expect(srcClip.originId).toBe(srcClip.id);
  });

  it('resizeOutput reflows static page 1 and later pages onto the new canvas', () => {
    const anchoredShape = (id: string) => ({
      id,
      type: 'shape' as const,
      shape: 'rect' as const,
      x: 800,
      y: 880,
      width: 100,
      height: 100,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      anchor: 'bottom-right' as const,
    });
    const doc = createBlankDoc();
    const output = doc.outputs[0] as any;
    output.children = [{ ...anchoredShape('shape-page-1'), originId: 'origin-page-1' }];
    output.pages = [{ id: 'page-2', children: [anchoredShape('shape-page-2')] }];

    const result = makeService().applyOps(doc, [
      {
        op: 'resizeOutput',
        outputIndex: 0,
        width: 1080,
        height: 1920,
        formatId: 'custom-tall',
        name: 'Tall',
      },
    ]);

    const resized = result.outputs[0] as any;
    const page1 = resized.children[0];
    const page2 = resized.pages[0].children[0];
    expect(resized).toMatchObject({ width: 1080, height: 1920, formatId: 'custom-tall', name: 'Tall' });
    expect(page1.y).not.toBe(880);
    expect(page2.y).not.toBe(880);
    expect(page2.x).toBe(page1.x);
    expect(page2.y).toBe(page1.y);
    expect(page2.width).toBe(page1.width);
    expect(page2.height).toBe(page1.height);
    expect(page1.x + page1.width).toBeGreaterThan(1080 * 0.9);
    expect(page1.y + page1.height).toBeGreaterThan(1920 * 0.9);
    expect(page1).toMatchObject({ id: 'shape-page-1', originId: 'origin-page-1' });
    expect(page2).toMatchObject({ id: 'shape-page-2', originId: 'shape-page-2' });
  });

  it('resizeOutput keeps element ids so later ops in the batch still apply', () => {
    const doc = createBlankDoc();
    const output = doc.outputs[0] as any;
    output.children = [{
      ...minimalImageElement,
      id: 'headline',
      originId: 'headline-origin',
      text: 'Before',
    }];

    const result = makeService().applyOps(doc, [
      { op: 'resizeOutput', outputIndex: 0, width: 1080, height: 1920 },
      {
        op: 'updateElement',
        outputIndex: 0,
        elementId: 'headline',
        patch: { text: 'After' },
      },
    ]);

    expect((result.outputs[0] as any).children[0]).toMatchObject({
      id: 'headline',
      originId: 'headline-origin',
      text: 'After',
    });
  });

  it('resizeOutput reflows a video output in place and rejects a bad index', () => {
    const doc = videoDoc();
    const result = makeService().applyOps(doc, [
      { op: 'resizeOutput', outputIndex: 0, width: 1080, height: 1920, formatId: 'custom-tall' },
    ]);
    const out = result.outputs[0] as any;
    expect(out).toMatchObject({ width: 1080, height: 1920, formatId: 'custom-tall', durationMs: 10000 });
    expect(out.tracks[0].clips[0].id).toBe('clip-1'); // ids preserved
    expect(out.tracks[0].clips[0].y).not.toBe(900);

    expect(() =>
      makeService().applyOps(doc, [
        { op: 'resizeOutput', outputIndex: 7, width: 1080, height: 1920 },
      ])
    ).toThrow(DesignerDocOpError);
  });

  it('image element ops still reject video outputs (gating unchanged)', () => {
    const doc = videoDoc();
    expect(() =>
      makeService().applyOps(doc, [
        { op: 'addElement', outputIndex: 0, element: minimalImageElement },
      ])
    ).toThrow(DesignerDocOpError);
  });

  it('enforces the pages-per-output cap', () => {
    const service = makeService();
    let doc = createBlankDoc();
    doc = service.applyOps(
      doc,
      Array.from({ length: 19 }, () => ({ op: 'addPage' as const, outputIndex: 0 }))
    );
    expect((doc.outputs[0] as any).pages).toHaveLength(19);
    expect(() =>
      service.applyOps(doc, [{ op: 'addPage', outputIndex: 0 }])
    ).toThrow(DesignerDocOpError);
  });
});

describe('DesignerDocService clip ops (video outputs)', () => {
  const videoDoc = () =>
    makeService().validate({
      version: 5,
      mode: 'video',
      outputs: [
        {
          id: 'out-v1',
          formatId: 'custom-wide',
          name: 'Wide',
          width: 1920,
          height: 1080,
          fps: 30,
          durationMs: 10000,
          tracks: [
            {
              id: 'trk-text',
              type: 'text',
              clips: [
                {
                  id: 'clip-1',
                  startMs: 500,
                  endMs: 4000,
                  text: 'Headline',
                  x: 460,
                  y: 900,
                  width: 1000,
                  height: 140,
                  fontSize: 64,
                  fill: '#ffffff',
                  transitionIn: { type: 'fade', durationMs: 400 },
                },
              ],
            },
            {
              id: 'trk-img',
              type: 'image',
              clips: [
                {
                  id: 'clip-2',
                  startMs: 0,
                  endMs: 10000,
                  src: 'https://example.com/bg.png',
                  fileId: 'file-1',
                },
              ],
            },
          ],
        },
      ],
    });

  it('applies updateClip text/style/geometry patches', () => {
    const result = makeService().applyOps(videoDoc(), [
      {
        op: 'updateClip',
        outputIndex: 0,
        clipId: 'clip-1',
        patch: {
          text: 'New headline',
          fill: '#ff0000',
          fillGradient: { type: 'linear', stops: [{ offset: 0, color: '#ff0000' }, { offset: 1, color: '#00ff00' }] },
          align: 'justify',
          fontStyle: 'italic',
          fontSize: 80,
          textStroke: { color: '#000000', width: 4 },
          y: 700,
        },
      },
    ]);
    const clip = (result.outputs[0] as any).tracks[0].clips[0];
    expect(clip.text).toBe('New headline');
    expect(clip.fill).toBe('#ff0000');
    expect(clip.fillGradient.stops).toHaveLength(2);
    expect(clip.align).toBe('justify');
    expect(clip.fontStyle).toBe('italic');
    expect(clip.fontSize).toBe(80);
    expect(clip.textStroke).toEqual({ color: '#000000', width: 4 });
    expect(result.version).toBe(14);
    expect(clip.y).toBe(700);
    expect(clip.startMs).toBe(500); // timing untouched
    expect(clip.id).toBe('clip-1');
  });

  it('applies a validated motion-path patch and stamps doc v15', () => {
    const motionPath = {
      points: [{ x: 10, y: 20, tMs: 0 }, { x: 200, y: 300, tMs: 4000 }],
      ease: 'easeOut' as const,
      followRotation: true,
    };
    const result = makeService().applyOps(videoDoc(), [
      { op: 'updateClip', outputIndex: 0, clipId: 'clip-1', patch: { motionPath } },
    ]);
    expect(result.version).toBe(15);
    expect(result.outputs[0].tracks[0].clips[0].motionPath).toEqual(motionPath);
  });

  it('applies updateClip timing within the output duration', () => {
    const result = makeService().applyOps(videoDoc(), [
      {
        op: 'updateClip',
        outputIndex: 0,
        clipId: 'clip-1',
        patch: { startMs: 1000, endMs: 6000 },
      },
    ]);
    const clip = (result.outputs[0] as any).tracks[0].clips[0];
    expect(clip.startMs).toBe(1000);
    expect(clip.endMs).toBe(6000);
  });

  it('rejects updateClip timing past the output duration or inverted', () => {
    const doc = videoDoc();
    expect(() =>
      makeService().applyOps(doc, [
        {
          op: 'updateClip',
          outputIndex: 0,
          clipId: 'clip-1',
          patch: { endMs: 12000 },
        },
      ])
    ).toThrow(/exceeds the output duration/);
    expect(() =>
      makeService().applyOps(doc, [
        {
          op: 'updateClip',
          outputIndex: 0,
          clipId: 'clip-1',
          patch: { startMs: 5000, endMs: 4000 },
        },
      ])
    ).toThrow(/must be after startMs/);
  });

  it('updateClip rejects an unknown clip and an image output target', () => {
    const doc = videoDoc();
    expect(() =>
      makeService().applyOps(doc, [
        { op: 'updateClip', outputIndex: 0, clipId: 'nope', patch: { fill: '#000' } },
      ])
    ).toThrow(/not found/);

    const imageDoc = createBlankDoc();
    expect(() =>
      makeService().applyOps(imageDoc, [
        { op: 'updateClip', outputIndex: 0, clipId: 'clip-1', patch: { fill: '#000' } },
      ])
    ).toThrow(/targets an image output/);
  });

  it('updateClip patch rejects non-whitelisted keys', () => {
    expect(() =>
      makeService().applyOps(videoDoc(), [
        {
          op: 'updateClip',
          outputIndex: 0,
          clipId: 'clip-1',
          patch: { src: 'https://evil.example/x.png' } as any,
        },
      ])
    ).toThrow(BadRequestException);
  });

  it('applies updateClip media-presentation patches (fitMode/volume/speed/fades)', () => {
    const result = makeService().applyOps(videoDoc(), [
      {
        op: 'updateClip',
        outputIndex: 0,
        clipId: 'clip-2',
        patch: {
          fitMode: 'contain',
          volume: 0.5,
          speed: 1.5,
          fadeInMs: 200,
          fadeOutMs: 300,
        },
      },
    ]);
    const clip = (result.outputs[0] as any).tracks[1].clips[0];
    expect(clip.fitMode).toBe('contain');
    expect(clip.volume).toBe(0.5);
    expect(clip.speed).toBe(1.5);
    expect(clip.fadeInMs).toBe(200);
    expect(clip.fadeOutMs).toBe(300);
    // Timing untouched.
    expect(clip.startMs).toBe(0);
    expect(clip.endMs).toBe(10000);
  });

  it('rejects updateClip media-presentation values outside the clip bounds', () => {
    expect(() =>
      makeService().applyOps(videoDoc(), [
        { op: 'updateClip', outputIndex: 0, clipId: 'clip-2', patch: { volume: 2 } },
      ])
    ).toThrow(BadRequestException);
    expect(() =>
      makeService().applyOps(videoDoc(), [
        { op: 'updateClip', outputIndex: 0, clipId: 'clip-2', patch: { speed: 0 } },
      ])
    ).toThrow(BadRequestException);
    expect(() =>
      makeService().applyOps(videoDoc(), [
        { op: 'updateClip', outputIndex: 0, clipId: 'clip-2', patch: { fitMode: 'stretch' } },
      ])
    ).toThrow(BadRequestException);
  });

  it('round-trips a Freeze Frame hold without clamping speed 0', () => {
    const src = 'https://example.com/clip.mp4';
    const raw = {
      version: 18,
      mode: 'video',
      outputs: [
        {
          id: 'out-hold',
          formatId: 'custom',
          name: 'Custom',
          width: 1080,
          height: 1920,
          fps: 30,
          durationMs: 6000,
          tracks: [
            {
              id: 'trk-hold',
              type: 'video',
              clips: [
                { id: 'before', startMs: 0, endMs: 2000, src, trimInMs: 0, speed: 1 },
                { id: 'hold', startMs: 2000, endMs: 4000, src, trimInMs: 2000, speed: 0 },
                { id: 'after', startMs: 4000, endMs: 6000, src, trimInMs: 2000, speed: 1 },
              ],
            },
          ],
        },
      ],
    };
    const service = makeService();

    const lenient = service.validate(raw);
    expect((lenient.outputs[0] as any).tracks[0].clips[1].speed).toBe(0);
    // Second pass mirrors reopening the stored document after a save.
    const reopened = service.validate(JSON.parse(JSON.stringify(lenient)));
    expect((reopened.outputs[0] as any).tracks[0].clips[1].speed).toBe(0);

    const strict = service.validateStrict(raw);
    expect((strict.outputs[0] as any).tracks[0].clips[1].speed).toBe(0);

    // A hold saved by the old lenient parser is repaired before either parser
    // sees it, so the strict ops path accepts the stored document too.
    const clamped = JSON.parse(JSON.stringify(raw));
    clamped.outputs[0].tracks[0].clips[1].speed = 0.1;
    for (const doc of [service.validate(clamped), service.validateStrict(clamped)]) {
      expect((doc.outputs[0] as any).tracks[0].clips[1].speed).toBe(0);
    }
  });

  it('applies replaceClipMedia on an image clip', () => {
    const result = makeService().applyOps(videoDoc(), [
      {
        op: 'replaceClipMedia',
        outputIndex: 0,
        clipId: 'clip-2',
        src: 'https://example.com/new.png',
        fileId: 'file-2',
        naturalWidth: 800,
        naturalHeight: 600,
      },
    ]);
    const clip = (result.outputs[0] as any).tracks[1].clips[0];
    expect(clip.src).toBe('https://example.com/new.png');
    expect(clip.fileId).toBe('file-2');
    expect(clip.naturalWidth).toBe(800);
  });

  it('replaceClipMedia rejects clips on non-media tracks', () => {
    expect(() =>
      makeService().applyOps(videoDoc(), [
        {
          op: 'replaceClipMedia',
          outputIndex: 0,
          clipId: 'clip-1',
          src: 'https://example.com/new.png',
        },
      ])
    ).toThrow(/no media to replace/);
  });

  it('applies and removes transitions via updateTransition', () => {
    const service = makeService();
    let doc = videoDoc();
    doc = service.applyOps(doc, [
      {
        op: 'updateTransition',
        outputIndex: 0,
        clipId: 'clip-1',
        edge: 'out',
        transition: { type: 'dissolve', durationMs: 600 },
      },
    ]);
    let clip = (doc.outputs[0] as any).tracks[0].clips[0];
    expect(clip.transitionOut).toEqual({ type: 'dissolve', durationMs: 600 });
    expect(clip.transitionIn).toEqual({ type: 'fade', durationMs: 400 });

    // A transition longer than the clip clamps to the clip duration
    // (clip-1 runs 500–4000ms → 3500ms).
    doc = service.applyOps(doc, [
      {
        op: 'updateTransition',
        outputIndex: 0,
        clipId: 'clip-1',
        edge: 'out',
        transition: { type: 'dissolve', durationMs: 99999 },
      },
    ]);
    clip = (doc.outputs[0] as any).tracks[0].clips[0];
    expect(clip.transitionOut.durationMs).toBe(3500);

    // null removes the transition on that edge.
    doc = service.applyOps(doc, [
      {
        op: 'updateTransition',
        outputIndex: 0,
        clipId: 'clip-1',
        edge: 'out',
        transition: null,
      },
    ]);
    clip = (doc.outputs[0] as any).tracks[0].clips[0];
    expect(clip.transitionOut).toBeUndefined();
  });

  it('applies setOutputBackground on a video output', () => {
    const result = makeService().applyOps(videoDoc(), [
      {
        op: 'setOutputBackground',
        outputIndex: 0,
        background: {
          type: 'gradient',
          gradient: {
            type: 'linear',
            angle: 180,
            stops: [
              { color: '#000000', offset: 0 },
              { color: '#123456', offset: 1 },
            ],
          },
        },
      },
    ]);
    expect((result.outputs[0] as any).bg).toEqual({
      type: 'gradient',
      gradient: {
        type: 'linear',
        angle: 180,
        stops: [
          { color: '#000000', offset: 0 },
          { color: '#123456', offset: 1 },
        ],
      },
    });
  });

  it('clip ops are format-local: a second output is untouched', () => {
    const service = makeService();
    let doc = videoDoc();
    doc = service.applyOps(doc, [
      {
        op: 'addOutput',
        preset: { formatId: 'custom-tall', name: 'Tall', width: 1080, height: 1920 },
      },
    ]);
    const result = service.applyOps(doc, [
      {
        op: 'updateClip',
        outputIndex: 0,
        clipId: 'clip-1',
        patch: { text: 'Only here' },
      },
    ]);
    const other = (result.outputs[1] as any).tracks
      .find((t: any) => t.type === 'text')
      .clips.find((c: any) => c.originId === 'clip-1' || c.text);
    expect(other.text).toBe('Headline');
  });
});


describe('frozen outputs and carousel document ops', () => {
  it('rejects frozen source, resize and setDoc mutations while skipping frozen linked targets', () => {
    const service = makeService();
    let doc = service.applyOps(createBlankDoc(), [
      { op: 'addElement', outputIndex: 0, element: { ...minimalImageElement, originId: 'shared-text' } },
      {
        op: 'addOutput',
        preset: { formatId: 'x-post', name: 'X', width: 1200, height: 675 },
      },
      { op: 'setOutputFrozen', outputIndex: 1, frozen: true },
    ]);
    const sourceId = doc.outputs[0].children[0].id;
    const targetId = doc.outputs[1].children[0].id;

    doc = service.applyOps(doc, [
      {
        op: 'updateElement', outputIndex: 0, elementId: sourceId,
        patch: { text: 'After' }, scope: 'shared',
      },
    ]);
    expect(doc.outputs[0].children[0].text).toBe('After');
    expect(doc.outputs[1].children[0].text).toBe('Hello');

    for (const op of [
      { op: 'updateElement', outputIndex: 1, elementId: targetId, patch: { text: 'Rejected' } },
      { op: 'resizeOutput', outputIndex: 1, width: 500, height: 500 },
      { op: 'addPage', outputIndex: 1 },
      { op: 'removeOutput', outputIndex: 1 },
    ] as const) {
      expect(() => service.applyOps(doc, [op as any])).toThrowError(
        expect.objectContaining({ code: 'DESIGNER_OP_OUTPUT_FROZEN' })
      );
    }

    const replacement = structuredClone(doc);
    replacement.outputs[1].name = 'Replacement';
    expect(() => service.applyOps(doc, [{ op: 'setDoc', doc: replacement }])).toThrowError(
      expect.objectContaining({ code: 'DESIGNER_OP_OUTPUT_FROZEN' })
    );

    doc = service.applyOps(doc, [{ op: 'setOutputFrozen', outputIndex: 1, frozen: false }]);
    doc = service.applyOps(doc, [
      { op: 'resizeOutput', outputIndex: 1, width: 500, height: 500 },
    ]);
    expect(doc.outputs[1]).toMatchObject({ width: 500, height: 500, frozen: undefined });
  });

  it('seeds Add format from output 0 while another output is frozen', () => {
    const service = makeService();
    let doc = service.applyOps(createBlankDoc(), [
      { op: 'addElement', outputIndex: 0, element: minimalImageElement },
      { op: 'addOutput', preset: { formatId: 'x-post', name: 'X', width: 1200, height: 675 } },
    ]);
    doc = service.applyOps(doc, [
      {
        op: 'updateElement', outputIndex: 1, elementId: doc.outputs[1].children[0].id,
        patch: { text: 'Secondary' }, scope: 'format-only',
      },
      { op: 'setOutputFrozen', outputIndex: 1, frozen: true },
      { op: 'addOutput', preset: { formatId: 'ig-story', name: 'Story', width: 1080, height: 1920 } },
    ]);

    expect(doc.outputs).toHaveLength(3);
    expect(doc.outputs[2].children[0].text).toBe('Hello');
  });

  it('rejects a symbol-master replacement referenced by a frozen output', () => {
    const service = makeService();
    const instance = {
      ...minimalImageElement,
      id: 'instance', type: 'symbol', symbolId: 'sym-1', text: undefined,
    };
    const doc = service.validate({
      ...createBlankDoc(),
      outputs: [
        { ...createBlankDoc().outputs[0], children: [instance] },
        { ...createBlankDoc().outputs[0], id: 'out-frozen', frozen: true, children: [{ ...instance, id: 'instance-2' }] },
      ],
      symbols: [{
        id: 'sym-1', name: 'Shared', width: 100, height: 50,
        children: [{ ...minimalImageElement, id: 'master' }],
      }],
    });
    const replacement = structuredClone(doc);
    replacement.symbols![0].children[0].text = 'Changed';

    expect(() => service.applyOps(doc, [{ op: 'setDoc', doc: replacement }])).toThrowError(
      expect.objectContaining({ code: 'DESIGNER_OP_OUTPUT_FROZEN' })
    );
  });

  it('inserts carousel slides after a position and promotes a duplicate when slide 1 is deleted', () => {
    const service = makeService();
    let doc = service.applyOps(createBlankDoc(), [
      { op: 'addElement', outputIndex: 0, element: minimalImageElement },
      { op: 'addPage', outputIndex: 0, name: 'Last' },
      { op: 'addPage', outputIndex: 0, name: 'Middle', afterPageNumber: 0 },
      { op: 'duplicatePage', outputIndex: 0, pageNumber: 0 },
    ]);
    expect(doc.outputs[0].pages?.map((page) => page.name)).toEqual([
      undefined, 'Middle', 'Last',
    ]);
    const originalId = doc.outputs[0].children[0].id;

    doc = service.applyOps(doc, [
      { op: 'removePage', outputIndex: 0, pageNumber: 0, allowFirst: true },
    ]);
    expect(doc.outputs[0].children).toHaveLength(1);
    expect(doc.outputs[0].children[0].text).toBe('Hello');
    expect(doc.outputs[0].children[0].id).not.toBe(originalId);
    expect(doc.outputs[0].pages?.map((page) => page.name)).toEqual(['Middle', 'Last']);
  });
});
