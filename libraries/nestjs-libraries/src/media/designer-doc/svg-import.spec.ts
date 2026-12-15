import { describe, it, expect } from 'vitest';
import { parseSvgDocument, svgToPathElements } from './svg-import';
import { pathBounds } from './path-geometry';

/**
 * Dropping an SVG on the Designer used to produce a RASTER — uploaded, loaded
 * as an `<img>`, placed as an `image` element — so a vector arrived as pixels
 * and could be neither recoloured nor reshaped.
 */

const box = { x: 100, y: 100, width: 200, height: 200 };

describe('parseSvgDocument', () => {
  it('reads the viewBox — including a nonzero origin — and falls back to width/height', () => {
    expect(parseSvgDocument('<svg viewBox="0 0 24 24"></svg>').viewBox).toEqual({
      minX: 0,
      minY: 0,
      width: 24,
      height: 24,
    });
    expect(parseSvgDocument('<svg viewBox="100 50 24 24"></svg>').viewBox).toEqual({
      minX: 100,
      minY: 50,
      width: 24,
      height: 24,
    });
    expect(parseSvgDocument('<svg viewBox="-0.5,-0.5,10,10"></svg>').viewBox).toEqual({
      minX: -0.5,
      minY: -0.5,
      width: 10,
      height: 10,
    });
    expect(parseSvgDocument('<svg width="48" height="32"></svg>').viewBox).toEqual({
      minX: 0,
      minY: 0,
      width: 48,
      height: 32,
    });
    // A malformed origin must fall back to width/height instead of carrying a
    // NaN into the import translation.
    expect(
      parseSvgDocument('<svg viewBox="x 0 24 24" width="48" height="32"></svg>').viewBox
    ).toEqual({ minX: 0, minY: 0, width: 48, height: 32 });
    expect(parseSvgDocument('<svg></svg>').viewBox).toBeNull();
  });

  it('translates every primitive, not just <path>', () => {
    const svg = `<svg viewBox="0 0 100 100">
      <path d="M0 0 L10 0 L10 10 Z"/>
      <rect x="0" y="0" width="10" height="10"/>
      <circle cx="50" cy="50" r="20"/>
      <ellipse cx="50" cy="50" rx="20" ry="10"/>
      <line x1="0" y1="0" x2="10" y2="10"/>
      <polyline points="0,0 5,5 10,0"/>
      <polygon points="0,0 10,0 5,10"/>
    </svg>`;
    expect(parseSvgDocument(svg).shapes).toHaveLength(7);
  });

  it('rounds a rect the way the rx/ry attributes ask for', () => {
    const square = parseSvgDocument('<svg><rect width="10" height="10"/></svg>').shapes[0];
    const rounded = parseSvgDocument(
      '<svg><rect width="10" height="10" rx="2"/></svg>'
    ).shapes[0];
    expect(square.nodes).toHaveLength(4);
    expect(rounded.nodes.length).toBeGreaterThan(4);
  });

  it('distinguishes an absent fill from fill="none"', () => {
    // SVG's initial fill is black; `none` means no paint at all, and treating
    // the two alike would flood every stroked outline.
    const [implicit] = parseSvgDocument('<svg><rect width="9" height="9"/></svg>').shapes;
    const [explicit] = parseSvgDocument(
      '<svg><rect width="9" height="9" fill="none" stroke="#ff0000" stroke-width="2"/></svg>'
    ).shapes;
    expect(implicit.fill).toBe('#000000');
    expect(explicit.fill).toBeUndefined();
    expect(explicit.stroke).toBe('#ff0000');
    expect(explicit.strokeWidth).toBe(2);
  });

  it('does not pretend to import what it cannot express', () => {
    const svg = '<svg><text x="0" y="0">hi</text><image href="x.png"/><rect width="9" height="9"/></svg>';
    const result = parseSvgDocument(svg);
    expect(result.shapes).toHaveLength(1);
    expect(result.skipped.sort()).toEqual(['image', 'text']);
  });

  it('ignores a gradient reference rather than filling with the raw url()', () => {
    const [shape] = parseSvgDocument(
      '<svg><rect width="9" height="9" fill="url(#grad)"/></svg>'
    ).shapes;
    expect(shape.fill).toBeUndefined();
  });

  it('inherits fill and stroke through groups', () => {
    const [shape] = parseSvgDocument(
      '<svg><g fill="#ff0000" stroke="#0000ff" stroke-width="3"><rect width="10" height="10"/></g></svg>'
    ).shapes;
    expect(shape.fill).toBe('#ff0000');
    expect(shape.stroke).toBe('#0000ff');
    expect(shape.strokeWidth).toBe(3);
  });

  it('inherits from the nearest group and stops at the closing tag', () => {
    const shapes = parseSvgDocument(`<svg>
      <g fill="#ff0000"><g fill="#00ff00"><rect width="10" height="10"/></g>
        <rect width="10" height="10"/></g>
      <rect width="10" height="10"/>
    </svg>`).shapes;
    expect(shapes.map((shape) => shape.fill)).toEqual(['#00ff00', '#ff0000', '#000000']);
  });

  it('imports paint declared in an inline style', () => {
    const [shape] = parseSvgDocument(
      '<svg><rect width="10" height="10" style="fill:#ff0000; stroke:#0000ff; stroke-width:2.5"/></svg>'
    ).shapes;
    expect(shape.fill).toBe('#ff0000');
    expect(shape.stroke).toBe('#0000ff');
    expect(shape.strokeWidth).toBe(2.5);
  });

  it('inherits an inline style from a group', () => {
    const [shape] = parseSvgDocument(
      '<svg><g style="fill:#ff0000; stroke:#0000ff; stroke-width:4"><rect width="10" height="10"/></g></svg>'
    ).shapes;
    expect(shape.fill).toBe('#ff0000');
    expect(shape.stroke).toBe('#0000ff');
    expect(shape.strokeWidth).toBe(4);
  });

  it('lets an inline style outrank a presentation attribute on the same element', () => {
    const [shape] = parseSvgDocument(
      '<svg><rect width="10" height="10" fill="#00ff00" style="fill: #ff0000 !important"/></svg>'
    ).shapes;
    expect(shape.fill).toBe('#ff0000');
  });

  it('lets an own attribute outrank inherited group paint', () => {
    const [shape] = parseSvgDocument(
      '<svg><g style="fill:#ff0000"><rect width="10" height="10" fill="#00ff00"/></g></svg>'
    ).shapes;
    expect(shape.fill).toBe('#00ff00');
  });

  it('reads style and width only from their own attributes', () => {
    // `-` is a regex word boundary, so an unanchored attribute read lets
    // `font-style` answer for `style` and `stroke-width` for `width`.
    const [styled] = parseSvgDocument(
      '<svg><rect font-style="normal" style="fill:#ff0000" width="10" height="10"/></svg>'
    ).shapes;
    expect(styled.fill).toBe('#ff0000');

    const [sized] = parseSvgDocument(
      '<svg><rect stroke="#000" stroke-width="3" width="10" height="10"/></svg>'
    ).shapes;
    expect(pathBounds(sized.nodes)?.maxX).toBe(10);
    expect(sized.strokeWidth).toBe(3);
  });

  it('stops inheritance with an explicit none', () => {
    const [shape, strokeOnly] = parseSvgDocument(`<svg>
      <g fill="#ff0000" stroke="#0000ff">
        <rect width="10" height="10" fill="none" stroke="none"/>
        <rect width="10" height="10"/>
      </g>
    </svg>`).shapes;
    expect(shape.fill).toBeUndefined();
    expect(shape.stroke).toBeUndefined();
    expect(strokeOnly.fill).toBe('#ff0000');
    expect(strokeOnly.stroke).toBe('#0000ff');
  });

  it('inherits a group stroke-width into the transform scale', () => {
    const [shape] = parseSvgDocument(
      '<svg><g stroke="#000" stroke-width="2" transform="scale(3)"><rect width="9" height="9"/></g></svg>'
    ).shapes;
    expect(shape.strokeWidth).toBeCloseTo(6, 6);
  });

  it('honours inherit without losing the inherited value', () => {
    const [shape] = parseSvgDocument(
      '<svg><g fill="#ff0000"><rect width="10" height="10" fill="inherit"/></g></svg>'
    ).shapes;
    expect(shape.fill).toBe('#ff0000');
  });

  it('does not leak paint out of a skipped subtree', () => {
    const { shapes, skipped } = parseSvgDocument(
      '<svg><defs><g fill="#ff0000"><rect width="9" height="9"/></g></defs><rect width="5" height="5"/></svg>'
    );
    expect(shapes).toHaveLength(1);
    expect(shapes[0].fill).toBe('#000000');
    expect(skipped).toEqual([]);
  });

  it('does not import shapes inside comments', () => {
    const svg = `<svg viewBox="0 0 10 10">
      <!-- <rect width="9" height="9"/> -->
      <!-- commented <circle cx="5" cy="5" r="4"/> out -->
      <rect width="5" height="5"/>
    </svg>`;
    const result = parseSvgDocument(svg);
    expect(result.shapes).toHaveLength(1);
    expect(pathBounds(result.shapes[0].nodes)).toEqual({
      minX: 0,
      minY: 0,
      maxX: 5,
      maxY: 5,
    });
  });

  it('skips the whole subtree of non-rendered containers', () => {
    const svg = `<svg viewBox="0 0 10 10">
      <defs>
        <rect width="9" height="9"/>
        <g><circle cx="5" cy="5" r="4"/></g>
      </defs>
      <clipPath id="c"><rect width="9" height="9"/></clipPath>
      <mask id="m"><rect width="9" height="9"/></mask>
      <symbol id="s"><rect width="9" height="9"/></symbol>
      <rect width="5" height="5"/>
    </svg>`;
    const result = parseSvgDocument(svg);
    expect(result.shapes).toHaveLength(1);
    expect(pathBounds(result.shapes[0].nodes)).toEqual({
      minX: 0,
      minY: 0,
      maxX: 5,
      maxY: 5,
    });
    // The defined symbol is still disclosed; its children are not imported.
    expect(result.skipped).toContain('symbol');
  });

  it('ignores markup in CDATA and processing instructions', () => {
    const svg = `<?xml version="1.0"?>
      <svg viewBox="0 0 10 10">
        <![CDATA[<rect width="9" height="9"/>]]>
        <rect width="5" height="5"/>
      </svg>`;
    expect(parseSvgDocument(svg).shapes).toHaveLength(1);
  });

  it('never treats script content as markup', () => {
    const svg = `<svg viewBox="0 0 10 10">
      <script><![CDATA[ const markup = '<rect width="9" height="9"/>'; ]]></script>
      <rect width="5" height="5"/>
    </svg>`;
    const result = parseSvgDocument(svg);
    expect(result.shapes).toHaveLength(1);
    expect(pathBounds(result.shapes[0].nodes)).toEqual({
      minX: 0,
      minY: 0,
      maxX: 5,
      maxY: 5,
    });
  });

  it('reports and skips a foreignObject subtree in any casing', () => {
    for (const tag of ['foreignObject', 'foreignobject', 'FOREIGNOBJECT']) {
      const svg = `<svg viewBox="0 0 10 10">
        <${tag} width="9" height="9"><rect width="9" height="9"/></${tag}>
        <rect width="5" height="5"/>
      </svg>`;
      const result = parseSvgDocument(svg);
      expect(result.shapes).toHaveLength(1);
      expect(pathBounds(result.shapes[0].nodes)).toEqual({
        minX: 0,
        minY: 0,
        maxX: 5,
        maxY: 5,
      });
      expect(result.skipped).toContain('foreignobject');
    }
  });

  it('does not end a tag at a > inside a quoted attribute value', () => {
    const [shape] = parseSvgDocument(
      '<svg><rect width="9" height="9" data-label="a > b"/></svg>'
    ).shapes;
    expect(pathBounds(shape.nodes)).toEqual({ minX: 0, minY: 0, maxX: 9, maxY: 9 });
  });

  it('does not treat a < inside a quoted attribute value as markup', () => {
    const [shape] = parseSvgDocument(
      '<svg><rect width="9" height="9" data-label="a < b"/></svg>'
    ).shapes;
    expect(pathBounds(shape.nodes)).toEqual({ minX: 0, minY: 0, maxX: 9, maxY: 9 });
  });

  it('keeps an apostrophe inside a quoted attribute value', () => {
    // Only a quote after `=` opens quote state, but a value that does open it
    // must still tolerate both quote characters and `>`.
    const [shape] = parseSvgDocument(
      `<svg><rect width="9" height="9" data-label="it's > fine"/></svg>`
    ).shapes;
    expect(pathBounds(shape.nodes)).toEqual({ minX: 0, minY: 0, maxX: 9, maxY: 9 });
  });

  it('keeps visible siblings when non-rendered text contains a bare <', () => {
    // A `<` in title/desc text is not markup. The scanner used to consume the
    // container's own closing tag, so the hidden frame never closed and every
    // later sibling was silently dropped (with an empty `skipped` list). An
    // apostrophe after the bare `<` used to open the scanner's quote state and
    // run to EOF, dropping the closing tag just the same.
    for (const text of ['2 < 3', 'use <b here', "2 < 3 it's fine"]) {
      const svg = `<svg viewBox="0 0 10 10">
        <rect width="5" height="5"/>
        <desc>${text}</desc>
        <circle cx="5" cy="5" r="4"/>
      </svg>`;
      const result = parseSvgDocument(svg);
      expect(result.shapes).toHaveLength(2);
      // Nothing visible was dropped, so there is nothing to disclose.
      expect(result.skipped).toEqual([]);
    }
    const titled = parseSvgDocument(
      '<svg viewBox="0 0 10 10"><title>a < b</title><rect width="5" height="5"/></svg>'
    );
    expect(titled.shapes).toHaveLength(1);
  });

  it('keeps visible siblings when non-rendered text has < = and an unmatched quote', () => {
    // A prose `<` followed by `=` and an opening quote must stay text even when
    // the `<` is immediately followed by a name. Treating the quote as an
    // attribute value runs the tag scan to EOF, so the container never closes
    // and every later sibling is dropped without a `skipped` entry.
    for (const text of ['a < b = "c', 'a <b = "c', 'a <b c = "d']) {
      const svg = `<svg viewBox="0 0 10 10">
        <rect width="5" height="5"/>
        <desc>${text}</desc>
        <circle cx="5" cy="5" r="4"/>
      </svg>`;
      const result = parseSvgDocument(svg);
      expect(result.shapes).toHaveLength(2);
      // Nothing visible was dropped, so there is nothing to disclose.
      expect(result.skipped).toEqual([]);
    }
  });

  it('still hides a shape that follows a bare < in non-rendered text', () => {
    const svg = `<svg viewBox="0 0 10 10">
      <desc>2 <rect width="9" height="9"/></desc>
      <circle cx="5" cy="5" r="4"/>
    </svg>`;
    const result = parseSvgDocument(svg);
    // Only the visible circle imports; the rect is inside the non-rendered desc.
    expect(result.shapes).toHaveLength(1);
    const bounds = pathBounds(result.shapes[0].nodes);
    expect(bounds?.minX).toBeCloseTo(1, 6);
    expect(bounds?.minY).toBeCloseTo(1, 6);
    expect(bounds?.maxX).toBeCloseTo(9, 6);
    expect(bounds?.maxY).toBeCloseTo(9, 6);
  });

  it('scans a 40k-character unclosed tag in linear time', () => {
    // There is no `>` anywhere after the opening `<svg>`; a scanner that
    // retries from every `<` rescans the tail and takes hundreds of ms.
    const svg = `<svg viewBox="0 0 10 10">${'<rect '.repeat(6_700)}`;
    expect(svg.length).toBeGreaterThanOrEqual(40_000);
    const started = performance.now();
    expect(parseSvgDocument(svg).shapes).toEqual([]);
    expect(performance.now() - started).toBeLessThan(50);
  });

  it('scans bare < text in linear time', () => {
    // Resuming at the inner `<` must not rescan the tail from the original
    // `<`: each character is visited at most twice.
    const svg = `<svg viewBox="0 0 10 10">${'<a <'.repeat(10_000)}`;
    expect(svg.length).toBeGreaterThanOrEqual(40_000);
    const started = performance.now();
    expect(parseSvgDocument(svg).shapes).toEqual([]);
    expect(performance.now() - started).toBeLessThan(50);
  });

  it('scans deeply nested containers in linear time', () => {
    // A well-formed close matches the top frame. Rebuilding the open-frame
    // name list on every close made the parse quadratic: 22,857 nested groups
    // (160k characters) took about 1.9 s. The name index keeps it linear.
    const depth = 22_857;
    const svg = `<svg viewBox="0 0 10 10">${'<g>'.repeat(depth)}<rect width="5" height="5"/>${'</g>'.repeat(depth)}</svg>`;
    expect(svg.length).toBeGreaterThanOrEqual(160_000);
    const started = performance.now();
    const result = parseSvgDocument(svg);
    expect(result.shapes).toHaveLength(1);
    expect(result.skipped).toEqual([]);
    expect(performance.now() - started).toBeLessThan(400);
  });

  it('scans unmatched closing tags at depth in linear time', () => {
    // Every `</x>` matches no frame. Rebuilding the frame-name list for each
    // one made the scan quadratic on malformed documents.
    const depth = 4_000;
    // An innermost frame carries the only uniquely observable transform, so a
    // close handler that pops the top frame on a mismatched tag (instead of
    // leaving the still-open frames alone) lands the rect at the wrong y.
    const svg =
      `<svg viewBox="0 0 10 10"><g transform="translate(5 0)">` +
      `${'<g>'.repeat(depth - 1)}<g transform="translate(0 3)">` +
      `${'</x>'.repeat(depth)}<rect width="4" height="4"/></g></g></svg>`;
    expect(svg.length).toBeGreaterThanOrEqual(28_000);
    const started = performance.now();
    const result = parseSvgDocument(svg);
    expect(performance.now() - started).toBeLessThan(50);
    // The unmatched closes must not disturb the frames that are still open.
    expect(result.shapes).toHaveLength(1);
    expect(pathBounds(result.shapes[0].nodes)).toEqual({
      minX: 5,
      minY: 3,
      maxX: 9,
      maxY: 7,
    });
  });

  it('applies a transform on the shape itself', () => {
    const [shape] = parseSvgDocument(
      '<svg viewBox="0 0 100 100"><rect width="10" height="10" transform="translate(50 20)"/></svg>'
    ).shapes;
    expect(pathBounds(shape.nodes)).toEqual({ minX: 50, minY: 20, maxX: 60, maxY: 30 });
  });

  it('composes a transform list in SVG order (scale first, then translate)', () => {
    const [shape] = parseSvgDocument(
      '<svg viewBox="0 0 100 100"><rect width="10" height="10" transform="translate(10 0) scale(2)"/></svg>'
    ).shapes;
    expect(pathBounds(shape.nodes)).toEqual({ minX: 10, minY: 0, maxX: 30, maxY: 20 });
  });

  it('applies ancestor group transforms, including nested groups', () => {
    const svg = `<svg viewBox="0 0 100 100">
      <g transform="translate(50 20)">
        <g transform="scale(2)"><rect width="10" height="10"/></g>
      </g>
    </svg>`;
    const [shape] = parseSvgDocument(svg).shapes;
    expect(pathBounds(shape.nodes)).toEqual({ minX: 50, minY: 20, maxX: 70, maxY: 40 });
  });

  it('stops inheriting a group transform once the group closes', () => {
    const svg = `<svg viewBox="0 0 100 100">
      <g transform="translate(50 20)"><rect width="10" height="10"/></g>
      <rect width="10" height="10"/>
    </svg>`;
    const shapes = parseSvgDocument(svg).shapes;
    expect(pathBounds(shapes[1].nodes)).toEqual({ minX: 0, minY: 0, maxX: 10, maxY: 10 });
  });

  it('rotates and scales the control handles with the anchors', () => {
    const [shape] = parseSvgDocument(
      '<svg viewBox="0 0 100 100"><rect width="10" height="20" transform="rotate(90)"/></svg>'
    ).shapes;
    const bounds = pathBounds(shape.nodes);
    expect(bounds?.minX).toBeCloseTo(-20, 6);
    expect(bounds?.maxX).toBeCloseTo(0, 6);
    expect(bounds?.minY).toBeCloseTo(0, 6);
    expect(bounds?.maxY).toBeCloseTo(10, 6);
  });

  it('discloses a transform it cannot represent instead of succeeding silently', () => {
    const result = parseSvgDocument(
      '<svg><rect width="9" height="9" transform="perspective(10)"/></svg>'
    );
    expect(result.shapes).toHaveLength(1);
    expect(result.skipped).toContain('transform');
  });

  it('parses compact numbers delimited by sign and a second decimal point', () => {
    const result = parseSvgDocument(
      '<svg viewBox="0 0 100 100"><g transform="translate(50-20)"><rect width="10" height="10" transform="matrix(.5 0 0 .5-10-20) translate(.5.5)"/></g></svg>'
    );
    expect(result.skipped).toEqual([]);
    const first = result.shapes[0].nodes[0];
    expect(first.x).toBeCloseTo(40.25, 6);
    expect(first.y).toBeCloseTo(-39.75, 6);
  });

  it('rejects a malformed transform list instead of partially applying it', () => {
    for (const transform of ['translate(1 2) bogus', 'translate(1-)']) {
      const result = parseSvgDocument(
        `<svg><rect width="9" height="9" transform="${transform}"/></svg>`
      );
      expect(result.skipped).toEqual(['transform']);
    }
  });

  it('parses a long malformed transform without quadratic rescanning', () => {
    for (const raw of ['a('.repeat(20_000), 'a'.repeat(40_000)]) {
      const started = performance.now();
      const result = parseSvgDocument(
        `<svg><rect width="9" height="9" transform="${raw}"/></svg>`
      );
      expect(result.skipped).toEqual(['transform']);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  it('carries a transform scale into stroke width', () => {
    const [shape] = parseSvgDocument(
      '<svg><rect width="9" height="9" stroke-width="2" transform="scale(3)"/></svg>'
    ).shapes;
    expect(shape.strokeWidth).toBeCloseTo(6, 6);
  });

  it('discloses a stroke that a non-uniform transform would distort', () => {
    const skippedFor = (transform: string): string[] =>
      parseSvgDocument(
        `<svg><rect width="9" height="9" stroke="#000" stroke-width="1" transform="${transform}"/></svg>`
      ).skipped;
    expect(skippedFor('scale(2 8)')).toEqual(['transform']);
    expect(skippedFor('skewX(30)')).toEqual(['transform']);
    expect(skippedFor('rotate(33) scale(3)')).toEqual([]);
    expect(
      parseSvgDocument('<svg><rect width="9" height="9" transform="scale(2 8)"/></svg>').skipped
    ).toEqual([]);
  });

  it('reads width only from its own attribute, not stroke-width', () => {
    // `-` is a regex word boundary, so an unanchored attribute read lets a
    // longer hyphenated name answer for the shorter one (`stroke-width` for
    // `width`; once inline styles are read, `font-style` for `style`).
    const [sized] = parseSvgDocument(
      '<svg><rect stroke="#000" stroke-width="3" width="10" height="10"/></svg>'
    ).shapes;
    expect(pathBounds(sized.nodes)?.maxX).toBe(10);
    expect(sized.strokeWidth).toBe(3);
  });
});

describe('svgToPathElements', () => {
  it('keeps shapes in the right places relative to each other', () => {
    // Two 10×10 squares at opposite corners of a 100×100 viewBox: after import
    // the second must still be down and to the right of the first.
    const svg = `<svg viewBox="0 0 100 100">
      <rect x="0" y="0" width="10" height="10"/>
      <rect x="90" y="90" width="10" height="10"/>
    </svg>`;
    const { elements } = svgToPathElements(svg, box);
    expect(elements).toHaveLength(2);
    expect(elements[1].x).toBeGreaterThan(elements[0].x);
    expect(elements[1].y).toBeGreaterThan(elements[0].y);
    // Scaled 2× (200px box / 100 viewBox) and anchored at the box origin.
    expect(elements[0].x).toBeCloseTo(100, 3);
    expect(elements[0].width).toBeCloseTo(20, 3);
  });

  it('anchors a shape to a nonzero viewBox origin', () => {
    // The rectangle exactly fills a viewport that starts at (100,100), so it
    // must fill the fitted box just like equivalent zero-origin artwork.
    const svg =
      '<svg viewBox="100 100 100 100"><rect x="100" y="100" width="100" height="100"/></svg>';
    const { elements } = svgToPathElements(svg, box);
    expect(elements).toHaveLength(1);
    expect(elements[0].x).toBeCloseTo(100, 3);
    expect(elements[0].y).toBeCloseTo(100, 3);
    expect(elements[0].width).toBeCloseTo(200, 3);
    expect(elements[0].height).toBeCloseTo(200, 3);
  });

  it('keeps shapes in the right places inside a negative-origin viewBox', () => {
    const svg = `<svg viewBox="-50 -50 100 100">
      <rect x="-50" y="-50" width="10" height="10"/>
      <rect x="40" y="40" width="10" height="10"/>
    </svg>`;
    const { elements } = svgToPathElements(svg, box);
    expect(elements).toHaveLength(2);
    // Scaled 2× inside the 200px box; the top-left square sits at the box
    // origin and the bottom-right square at its far corner.
    expect(elements[0].x).toBeCloseTo(100, 3);
    expect(elements[0].y).toBeCloseTo(100, 3);
    expect(elements[1].x).toBeCloseTo(280, 3);
    expect(elements[1].y).toBeCloseTo(280, 3);
  });

  it('applies shape and group transforms relative to a nonzero viewBox origin', () => {
    const svg = `<svg viewBox="10 10 100 100">
      <g transform="translate(5 5)">
        <rect x="10" y="10" width="10" height="10" transform="translate(50 20)"/>
      </g>
    </svg>`;
    const { elements } = svgToPathElements(svg, { x: 0, y: 0, width: 100, height: 100 });
    expect(elements).toHaveLength(1);
    // 1× fit: source (65,35) minus the (10,10) viewport origin.
    expect(elements[0].x).toBeCloseTo(55, 3);
    expect(elements[0].y).toBeCloseTo(25, 3);
    expect(elements[0].width).toBeCloseTo(10, 3);
    expect(elements[0].height).toBeCloseTo(10, 3);
  });

  it('scales uniformly, so nothing is distorted by a non-square box', () => {
    const svg = '<svg viewBox="0 0 100 100"><rect x="0" y="0" width="50" height="50"/></svg>';
    const { elements } = svgToPathElements(svg, { x: 0, y: 0, width: 400, height: 200 });
    expect(elements[0].width).toBeCloseTo(elements[0].height, 3);
    // Centred on the long axis, like a `contain` fit.
    expect(elements[0].x).toBeCloseTo(100, 3);
  });

  it('falls back to the shapes own extent when there is no viewBox', () => {
    const svg = '<svg><rect x="1000" y="1000" width="100" height="100"/></svg>';
    const { elements } = svgToPathElements(svg, box);
    expect(elements).toHaveLength(1);
    expect(elements[0].x).toBeCloseTo(100, 3);
    expect(elements[0].width).toBeCloseTo(200, 3);
  });

  it('keeps a transformed shape at its declared place in the fitted box', () => {
    const svg =
      '<svg viewBox="0 0 100 100"><g transform="translate(50 20)"><rect width="10" height="10"/></g></svg>';
    const { elements } = svgToPathElements(svg, box);
    expect(elements).toHaveLength(1);
    // 2× fit, so the group's (50,20) origin lands at (200,140) inside the box.
    expect(elements[0].x).toBeCloseTo(200, 3);
    expect(elements[0].y).toBeCloseTo(140, 3);
    expect(elements[0].width).toBeCloseTo(20, 3);
    expect(elements[0].height).toBeCloseTo(20, 3);
  });

  it('returns nothing, and no crash, for a file with no shapes', () => {
    expect(svgToPathElements('<svg></svg>', box).elements).toEqual([]);
    expect(svgToPathElements('not svg at all', box).elements).toEqual([]);
  });
});
