/**
 * An SVG document → editable `path` elements.
 *
 * Dropping an SVG on the Designer produced a raster: it was uploaded, loaded as
 * an `<img>` and placed as an `image` element, so a vector arrived as pixels
 * and could not be recoloured or reshaped. With a `d` parser (`svg-path-parse`)
 * the shapes can come in as real paths instead.
 *
 * Deliberately a SHAPE importer, not an SVG renderer: `path`, `rect`, `circle`,
 * `ellipse`, `line`, `polyline` and `polygon` become paths; gradients, filters,
 * clip paths, text and embedded images do not, and the caller is told how many
 * elements were skipped rather than being handed a silently wrong drawing.
 * Shape and ancestor-group `transform` attributes are folded into the nodes;
 * a transform the parser cannot represent is disclosed as skipped too.
 * `fill`, `stroke` and `stroke-width` are inherited through the group chain and
 * resolved with inline `style` declarations and simple class/element/id rules
 * from `<style>` blocks, as the SVG cascade specifies. Paint hidden behind an
 * at-rule (`@media`, `@supports`) is disclosed as skipped rather than imported
 * silently.
 *
 * Parsing is done with a single-pass tokenizer rather than a DOM: this module
 * is imported by the browser and by the server, and the server has no
 * DOMParser. Comments are discarded and the children of non-rendered
 * containers (`defs`, `clipPath`, `mask`, `symbol`, …) are skipped, so a
 * commented-out or merely defined shape never becomes artwork. The input is a
 * file the user chose, and nothing here executes or fetches anything — every
 * token is read as geometry.
 */

import { parseSvgPathData } from './svg-path-parse';
import {
  normalisePathToBox,
  pathBounds,
  scalePathNodes,
  translatePathNodes,
  type DesignerPathNode,
} from './path-geometry';

export interface ImportedShape {
  nodes: DesignerPathNode[];
  closed: boolean;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
}

export interface SvgImportResult {
  shapes: ImportedShape[];
  /** The source viewBox (including its origin), or the width/height attributes, or null. */
  viewBox: { minX: number; minY: number; width: number; height: number } | null;
  /**
   * Tags whose visible content cannot be expressed, `transform` when one could
   * not be applied, or `style-class` for a selector the importer cannot evaluate.
   */
  skipped: string[];
}

/**
 * Elements that draw something we deliberately do not translate.
 * Lower-case, matching the tokenised tag names they are compared with.
 */
const UNSUPPORTED = ['text', 'image', 'use', 'foreignobject', 'symbol'];

/**
 * Containers whose children are definitions (or otherwise never painted)
 * rather than visible artwork. Their whole subtree is skipped; the tags
 * themselves are not reported, because skipping them loses nothing visible.
 */
const NON_RENDERED = new Set([
  'defs',
  'clippath',
  'mask',
  'symbol',
  'pattern',
  'marker',
  'filter',
  'lineargradient',
  'radialgradient',
  'title',
  'desc',
  'metadata',
  'style',
  'script',
]);

/** Tags whose geometry `tagPathData` understands. */
const SHAPE_TAGS = ['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon'];

interface SvgTagToken {
  /** Lower-case local element name; a namespace prefix is stripped. */
  name: string;
  /** Raw source of the tag, used for attribute reads. */
  raw: string;
  closing: boolean;
  selfClosing: boolean;
}

const COMMENT_END = /-->|--!>/g;

/**
 * Index just past the HTML comment that opens at `start` (`<!--`), or -1 when
 * it is unterminated. HTML comments end at either `-->` or `--!>`; accepting
 * only `-->` would treat the rest of the document as commented out. A single
 * forward scan finds the earliest terminator without rescanning to EOF when
 * one form is absent, keeping comment-heavy documents linear.
 */
const htmlCommentEnd = (source: string, start: number): number => {
  COMMENT_END.lastIndex = start + 4;
  const match = COMMENT_END.exec(source);
  return match ? match.index + match[0].length : -1;
};

/**
 * Yield start and end tags in one pass over the document.
 *
 * Comments, CDATA sections, processing instructions and declarations are
 * consumed whole, so markup inside them is never seen as an element. A scan
 * that reaches EOF without a `>` ends tokenizing rather than retrying from the
 * next `<`: that is what keeps an unterminated tag linear instead of quadratic.
 */
function* svgTags(svg: string): Generator<SvgTagToken> {
  const length = svg.length;
  let index = 0;

  while (index < length) {
    const start = svg.indexOf('<', index);
    if (start === -1) return;

    if (svg.startsWith('<!--', start)) {
      const end = htmlCommentEnd(svg, start);
      if (end === -1) return;
      index = end;
      continue;
    }
    if (svg.startsWith('<![CDATA[', start)) {
      const end = svg.indexOf(']]>', start + 9);
      if (end === -1) return;
      index = end + 3;
      continue;
    }
    if (svg.startsWith('<?', start)) {
      const end = svg.indexOf('?>', start + 2);
      if (end === -1) return;
      index = end + 2;
      continue;
    }
    if (svg.startsWith('<!', start)) {
      // DOCTYPE / declaration. Track brackets so a `>` in an internal subset
      // does not end it early.
      let cursor = start + 2;
      let quote: string | null = null;
      let brackets = 0;
      for (; cursor < length; cursor++) {
        const char = svg[cursor];
        if (quote) {
          if (char === quote) quote = null;
        } else if (char === '"' || char === "'") {
          quote = char;
        } else if (char === '[') {
          brackets += 1;
        } else if (char === ']') {
          brackets = Math.max(0, brackets - 1);
        } else if (char === '>' && brackets === 0) {
          break;
        }
      }
      if (cursor >= length) return;
      index = cursor + 1;
      continue;
    }

    // A start or end tag. Scan to the first `>` outside a quoted value, so a
    // `>` inside an attribute cannot truncate the tag.
    let cursor = start + 1;
    let quote: string | null = null;
    for (; cursor < length; cursor++) {
      const char = svg[cursor];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        break;
      }
    }
    if (cursor >= length) return; // unterminated tag: no later `<` is markup

    const raw = svg.slice(start, cursor + 1);
    index = cursor + 1;
    const head = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:._-]*)/.exec(raw);
    if (!head) continue; // `< ` or similar is not an element
    const qualifiedName = head[2].toLowerCase();
    // A namespace prefix (`svg:foreignObject`) is not part of the element name;
    // only the local name decides whether it is unsupported or non-rendered.
    const token: SvgTagToken = {
      name: qualifiedName.slice(qualifiedName.lastIndexOf(':') + 1),
      raw,
      closing: head[1] === '/',
      selfClosing: /\/\s*>$/.test(raw),
    };
    yield token;
    if (
      !token.closing &&
      !token.selfClosing &&
      (token.name === 'style' || token.name === 'script')
    ) {
      // Raw-text elements: CSS/JS may contain `<` (including malformed comment
      // markers or string literals) that is not markup. Jump to the closing tag
      // so tokenizing continues after the element instead of swallowing it.
      const close = new RegExp(
        `</(?:[a-zA-Z][a-zA-Z0-9._-]*:)?${token.name}\\s*>`,
        'gi'
      );
      close.lastIndex = index;
      const end = close.exec(svg);
      if (!end) return;
      index = end.index;
    }
  }
}

const attr = (tag: string, name: string): string | undefined => {
  // Anchor on whitespace before the name: `-` is a word boundary, so `\bstyle`
  // would also match `font-style`, and `\bwidth` would match `stroke-width`.
  // Every attribute in a token's `raw` follows whitespace (the tag name follows
  // `<`), so no real attribute loses its match.
  const match = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*"([^"]*)"|(?:^|\\s)${name}\\s*=\\s*'([^']*)'`
  ).exec(tag);
  return match ? (match[1] ?? match[2]) : undefined;
};

/**
 * An affine matrix in SVG's `matrix(a b c d e f)` order:
 * `x' = a·x + c·y + e`, `y' = b·x + d·y + f`.
 */
interface SvgMatrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

const IDENTITY: SvgMatrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

/** `m * n`, so a point handed through the result meets `n` first. */
const multiply = (m: SvgMatrix, n: SvgMatrix): SvgMatrix => ({
  a: m.a * n.a + m.c * n.b,
  b: m.b * n.a + m.d * n.b,
  c: m.a * n.c + m.c * n.d,
  d: m.b * n.c + m.d * n.d,
  e: m.a * n.e + m.c * n.f + m.e,
  f: m.b * n.e + m.d * n.f + m.f,
});

/** SVG's number grammar; sign and a second decimal point also delimit values. */
const SVG_NUMBER = /[+-]?(?:\d*\.\d+|\d+\.?)(?:[eE][+-]?\d+)?/g;

const numericArgs = (raw: string): number[] | null => {
  if (!raw.trim()) return [];
  // Every character must belong to a number or the separators between numbers,
  // so `50-20` and `.5.5` split while `1-` is rejected.
  if (raw.replace(SVG_NUMBER, '').replace(/[\s,]/g, '')) return null;
  return (raw.match(SVG_NUMBER) ?? []).map(Number);
};

/** One transform function → matrix, or null when its arguments are invalid. */
const transformFunction = (name: string, args: number[]): SvgMatrix | null => {
  switch (name.toLowerCase()) {
    case 'matrix':
      return args.length === 6
        ? { a: args[0], b: args[1], c: args[2], d: args[3], e: args[4], f: args[5] }
        : null;
    case 'translate':
      return args.length === 1 || args.length === 2
        ? { ...IDENTITY, e: args[0], f: args[1] ?? 0 }
        : null;
    case 'scale':
      return args.length === 1 || args.length === 2
        ? { a: args[0], b: 0, c: 0, d: args[1] ?? args[0], e: 0, f: 0 }
        : null;
    case 'rotate': {
      if (args.length !== 1 && args.length !== 3) return null;
      const radians = (args[0] * Math.PI) / 180;
      const rotation: SvgMatrix = {
        a: Math.cos(radians),
        b: Math.sin(radians),
        c: -Math.sin(radians),
        d: Math.cos(radians),
        e: 0,
        f: 0,
      };
      if (args.length === 1) return rotation;
      // `rotate(a, cx, cy)` rotates about (cx, cy), per the SVG spec.
      return multiply(
        multiply({ ...IDENTITY, e: args[1], f: args[2] }, rotation),
        { ...IDENTITY, e: -args[1], f: -args[2] }
      );
    }
    case 'skewx':
      return args.length === 1
        ? { ...IDENTITY, c: Math.tan((args[0] * Math.PI) / 180) }
        : null;
    case 'skewy':
      return args.length === 1
        ? { ...IDENTITY, b: Math.tan((args[0] * Math.PI) / 180) }
        : null;
    default:
      return null;
  }
};

/**
 * Parse a transform list (`translate(...) rotate(...)`) into one matrix.
 *
 * Functions compose in SVG's list order: `translate(...) scale(...)` scales a
 * point first and translates it afterwards. Returns null when the list cannot
 * be represented, so the caller can disclose it instead of pretending.
 */
const parseTransform = (raw: string | undefined): SvgMatrix | null => {
  if (raw === undefined || !raw.trim() || raw.trim().toLowerCase() === 'none') {
    return IDENTITY;
  }
  let matrix = IDENTITY;
  // Sticky so a malformed list fails once instead of rescanning from each
  // offset — an untrusted attribute can otherwise cost quadratic time.
  const fnRe = /[\s,]*([a-zA-Z]+)\s*\(([^()]*)\)[\s,]*/y;
  let consumed = 0;
  while (consumed < raw.length) {
    fnRe.lastIndex = consumed;
    const match = fnRe.exec(raw);
    if (!match) return null;
    const args = numericArgs(match[2]);
    if (!args) return null;
    const next = transformFunction(match[1], args);
    if (!next) return null;
    matrix = multiply(matrix, next);
    consumed = fnRe.lastIndex;
  }
  return matrix;
};

/** Apply an affine matrix to anchors and their control handles. */
const transformPathNodes = (
  nodes: DesignerPathNode[],
  m: SvgMatrix
): DesignerPathNode[] => {
  const point = (x: number, y: number) => ({
    x: m.a * x + m.c * y + m.e,
    y: m.b * x + m.d * y + m.f,
  });
  return nodes.map((n) => {
    const anchor = point(n.x, n.y);
    const out: DesignerPathNode = { x: anchor.x, y: anchor.y };
    if (typeof n.inX === 'number' && typeof n.inY === 'number') {
      const control = point(n.inX, n.inY);
      out.inX = control.x;
      out.inY = control.y;
    }
    if (typeof n.outX === 'number' && typeof n.outY === 'number') {
      const control = point(n.outX, n.outY);
      out.outX = control.x;
      out.outY = control.y;
    }
    return out;
  });
};

/** Uniform scale factor of a matrix, used to carry stroke width through it. */
const matrixScale = (m: SvgMatrix): number => Math.sqrt(Math.abs(m.a * m.d - m.b * m.c));

/**
 * Whether both axes keep an equal scale and stay perpendicular.
 *
 * A single `stroke-width` cannot describe a stroke stretched by a non-uniform
 * scale or a skew, so the caller discloses those instead of guessing.
 */
const isConformal = (m: SvgMatrix): boolean => {
  const first = m.a * m.a + m.b * m.b;
  const second = m.c * m.c + m.d * m.d;
  const tolerance = 1e-9 * Math.max(1, first, second);
  return Math.abs(first - second) <= tolerance && Math.abs(m.a * m.c + m.b * m.d) <= tolerance;
};

const numAttr = (tag: string, name: string, fallback = 0): number => {
  const raw = attr(tag, name);
  const value = raw === undefined ? NaN : parseFloat(raw);
  return Number.isFinite(value) ? value : fallback;
};

/**
 * The paint that applies to an element after inheritance.
 *
 * `null` means "explicitly no paint" — `none`, or a paint server this importer
 * cannot express. For stroke and stroke-width, `undefined` means nothing in the
 * ancestor chain set them; fill starts at SVG's initial black.
 */
interface ResolvedPaint {
  fill: string | null;
  stroke: string | null;
  strokeWidth?: number;
}

const INITIAL_PAINT: ResolvedPaint = { fill: '#000000', stroke: null };

/** One CSS declaration value, with its `!important` flag separated out. */
interface CssDeclaration {
  value: string;
  important: boolean;
}

type CssDeclarations = Map<string, CssDeclaration>;

interface CssSelector {
  tag?: string;
  id?: string;
  classes: string[];
  specificity: number;
}

interface CssRule {
  selector: CssSelector;
  declarations: CssDeclarations;
  specificity: number;
  order: number;
}

interface CompiledStyleSheet {
  rules: CssRule[];
  /** Selectors that may paint statically but cannot be evaluated by this importer. */
  unsupported: string[];
}

/** Properties whose value changes the imported paint. */
const PAINT_PROPERTIES = new Set(['fill', 'stroke', 'stroke-width']);

/**
 * Split CSS on a delimiter at nesting depth zero, so commas/semicolons inside
 * `url(...)`, strings or attribute selectors do not break a rule apart.
 */
const splitCss = (raw: string, delimiter: string): string[] => {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth = Math.max(0, depth - 1);
    else if (char === delimiter && depth === 0) {
      parts.push(raw.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts;
};

/** Declarations from a `style` attribute or a CSS rule body. */
const parseDeclarations = (raw: string): CssDeclarations => {
  const declarations: CssDeclarations = new Map();
  for (const part of splitCss(raw, ';')) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    const property = part.slice(0, colon).trim().toLowerCase();
    const rawValue = part.slice(colon + 1);
    const important = /!\s*important\s*$/i.test(rawValue);
    const value = rawValue.replace(/!\s*important\s*$/i, '').trim();
    if (!property || !value) continue;
    // Within one block the cascade ranks importance before source order, so a
    // later normal declaration must not overwrite an earlier `!important` one.
    const existing = declarations.get(property);
    if (existing?.important && !important) continue;
    declarations.set(property, { value, important });
  }
  return declarations;
};

/** Pseudo-classes whose rule only paints a transient state, not the static import. */
const STATE_PSEUDO =
  /:(?:hover|focus|focus-within|focus-visible|active|visited|target|checked|disabled|enabled|link|any-link)\b/i;

/**
 * A simple selector: an optional element/`*`, an optional id and any number of
 * classes. Anything with a combinator, attribute or pseudo-class is left for
 * `unsupported` (the importer cannot know which elements it would match).
 */
const parseSelector = (raw: string): CssSelector | null => {
  const selector = raw.trim();
  if (!selector || /[\s>+~[\]():]/.test(selector)) return null;
  const match = /^(\*|[a-zA-Z][a-zA-Z0-9_-]*)?((?:[.#][a-zA-Z0-9_-]+)*)$/.exec(selector);
  if (!match || (!match[1] && !match[2])) return null;
  const ids = [...match[2].matchAll(/#([a-zA-Z0-9_-]+)/g)];
  const classes = [...match[2].matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((item) => item[1]);
  const tag = match[1] && match[1] !== '*' ? match[1].toLowerCase() : undefined;
  return {
    tag,
    // Repeated ids only occur in invalid CSS; keeping the last is harmless.
    id: ids.at(-1)?.[1],
    classes,
    specificity: ids.length * 100 + classes.length * 10 + (tag ? 1 : 0),
  };
};

/** Index of the `}` matching the block opened at `open`, or -1 when unterminated. */
const blockEnd = (css: string, open: number): number => {
  let depth = 1;
  let quote: string | null = null;
  for (let cursor = open; cursor < css.length; cursor++) {
    const char = css[cursor];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}' && --depth === 0) {
      return cursor;
    }
  }
  return -1;
};

/**
 * The first `{` or `;` outside strings and brackets — the end of a rule prelude
 * or of a blockless at-rule statement. A `;` inside `url(...)` or a quoted
 * `@charset`/`@import` argument must not end the statement early.
 */
const preludeBoundary = (css: string, start: number): { index: number; char: '{' | ';' | null } => {
  let depth = 0;
  let quote: string | null = null;
  for (let cursor = start; cursor < css.length; cursor++) {
    const char = css[cursor];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '(' || char === '[') {
      depth += 1;
    } else if (char === ')' || char === ']') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && (char === '{' || char === ';')) {
      return { index: cursor, char };
    }
  }
  return { index: css.length, char: null };
};

/** Whether a block — possibly nested inside an at-rule — declares imported paint. */
const DECLARES_PAINT = /(?:^|[;{])\s*(?:fill|stroke|stroke-width)\s*:/i;

/**
 * Remove HTML comment markers until none remain, including markers re-formed
 * by removing overlapping or split markers (`<<!--!--` → `<!--` → empty).
 * A single stack scan stays linear while handling each character once.
 */
const stripHtmlCommentMarkers = (css: string): string => {
  const stack: string[] = [];
  for (let index = 0; index < css.length; index++) {
    stack.push(css[index]);
    const length = stack.length;
    const tail4 =
      length >= 4
        ? stack[length - 4] + stack[length - 3] + stack[length - 2] + stack[length - 1]
        : '';
    if (tail4 === '<!--' || tail4 === '--!>') {
      stack.length -= 4;
      continue;
    }
    if (length >= 3 && stack[length - 3] + stack[length - 2] + stack[length - 1] === '-->') {
      stack.length -= 3;
    }
  }
  return stack.join('');
};

/**
 * Contents of every `<style>` element outside comments, CDATA and declarations.
 * Scanning left to right makes comment membership exact — a `lastIndexOf`
 * check cannot tell nested or `--!>`-terminated comments apart.
 */
const collectStyleBlocks = (svg: string): string[] => {
  const blocks: string[] = [];
  const styleOpen = /<style\b[^>]*>/iy;
  let index = 0;
  while (index < svg.length) {
    const start = svg.indexOf('<', index);
    if (start === -1) break;
    if (svg.startsWith('<!--', start)) {
      const end = htmlCommentEnd(svg, start);
      if (end === -1) break;
      index = end;
      continue;
    }
    if (svg.startsWith('<![CDATA[', start)) {
      const end = svg.indexOf(']]>', start + 9);
      if (end === -1) break;
      index = end + 3;
      continue;
    }
    if (svg.startsWith('<?', start)) {
      const end = svg.indexOf('?>', start + 2);
      if (end === -1) break;
      index = end + 2;
      continue;
    }
    if (svg.startsWith('<!', start)) {
      let cursor = start + 2;
      let quote: string | null = null;
      let brackets = 0;
      for (; cursor < svg.length; cursor++) {
        const char = svg[cursor];
        if (quote) {
          if (char === quote) quote = null;
        } else if (char === '"' || char === "'") {
          quote = char;
        } else if (char === '[') {
          brackets += 1;
        } else if (char === ']') {
          brackets = Math.max(0, brackets - 1);
        } else if (char === '>' && brackets === 0) {
          break;
        }
      }
      if (cursor >= svg.length) break;
      index = cursor + 1;
      continue;
    }
    styleOpen.lastIndex = start;
    const open = styleOpen.exec(svg);
    if (!open) {
      index = start + 1;
      continue;
    }
    const close = /<\/style\s*>/gi;
    close.lastIndex = start + open[0].length;
    const end = close.exec(svg);
    if (!end) break;
    blocks.push(svg.slice(start + open[0].length, end.index));
    index = end.index + end[0].length;
  }
  return blocks;
};

/**
 * Rules from a `<style>` element. Comments and CDATA wrappers are stripped
 * before this runs. Blockless at-rules (`@charset`, `@import`) are skipped as a
 * statement so the rule after them still parses. A block at-rule (`@media`,
 * `@supports`, …) can paint the static image, but its condition cannot be
 * evaluated here: when its body declares paint it is disclosed as
 * `style-class` instead of importing black silently.
 */
const compileStyleSheet = (svg: string): CompiledStyleSheet => {
  const result: CompiledStyleSheet = { rules: [], unsupported: [] };
  // A commented-out <style> element is markup, not a stylesheet. The comment
  // wrappers *inside* an old-style `<style><!-- … --></style>` are not: strip
  // those markers so the stylesheet itself still reads.
  const css = collectStyleBlocks(svg)
    .map((block) =>
      stripHtmlCommentMarkers(block)
        .replace(/<!\[CDATA\[|\]\]>/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
    )
    .join('\n');
  if (!css.trim()) return result;

  let index = 0;
  let order = 0;
  while (index < css.length) {
    const boundary = preludeBoundary(css, index);
    if (!boundary.char) break;
    const prelude = css.slice(index, boundary.index).trim();

    if (boundary.char === ';') {
      // A blockless at-rule only carries metadata; advance past its terminator
      // rather than treating the next selector as part of the at-rule.
      index = boundary.index + 1;
      continue;
    }

    const close = blockEnd(css, boundary.index + 1);
    if (close === -1) break;
    const body = css.slice(boundary.index + 1, close);
    index = close + 1;
    if (!prelude) continue;
    if (prelude.startsWith('@')) {
      if (DECLARES_PAINT.test(body)) result.unsupported.push('style-class');
      continue;
    }

    const declarations = parseDeclarations(body);
    for (const part of splitCss(prelude, ',')) {
      const selector = parseSelector(part);
      if (selector) {
        result.rules.push({
          selector,
          declarations,
          specificity: selector.specificity,
          order: order++,
        });
        continue;
      }
      const paints = [...declarations.keys()].some((property) => PAINT_PROPERTIES.has(property));
      // State-only rules do not affect the rendered static image.
      if (paints && part.trim() && !STATE_PSEUDO.test(part)) {
        result.unsupported.push(part.trim().includes('.') ? 'style-class' : 'style');
      }
    }
  }
  return result;
};

const selectorMatches = (
  selector: CssSelector,
  name: string,
  id: string | undefined,
  classes: Set<string>
): boolean =>
  (!selector.tag || selector.tag === name) &&
  (!selector.id || selector.id === id) &&
  selector.classes.every((className) => classes.has(className));

interface RankedDeclaration extends CssDeclaration {
  specificity: number;
  order: number;
}

const outranks = (candidate: RankedDeclaration, current?: RankedDeclaration): boolean =>
  !current ||
  (candidate.important !== current.important
    ? candidate.important
    : candidate.specificity !== current.specificity
      ? candidate.specificity > current.specificity
      : candidate.order > current.order);

/**
 * The winning declaration for a paint property: a CSS rule outranks a
 * presentation attribute, and an inline style outranks both (unless a CSS rule
 * is `!important`). Inherited values only apply when the element sets nothing.
 */
const winningDeclaration = (
  name: string,
  tag: string,
  style: CssDeclarations,
  sheet: CompiledStyleSheet,
  property: string
): string | undefined => {
  let winner: RankedDeclaration | undefined;
  const presentation = attr(tag, property);
  if (presentation !== undefined) {
    winner = { value: presentation, important: false, specificity: 0, order: -1 };
  }

  const id = attr(tag, 'id');
  const attributeClasses = (attr(tag, 'class') ?? '').trim().split(/\s+/);
  const classes = new Set(attributeClasses.filter(Boolean));
  for (const rule of sheet.rules) {
    if (!selectorMatches(rule.selector, name, id, classes)) continue;
    const declaration = rule.declarations.get(property);
    if (!declaration) continue;
    const candidate: RankedDeclaration = {
      ...declaration,
      specificity: rule.specificity,
      order: rule.order,
    };
    if (outranks(candidate, winner)) winner = candidate;
  }

  const own = style.get(property);
  if (own) {
    const candidate: RankedDeclaration = {
      ...own,
      specificity: 1000,
      order: Number.MAX_SAFE_INTEGER,
    };
    if (outranks(candidate, winner)) winner = candidate;
  }
  return winner?.value;
};

/** Declarations from an inline `style` attribute. */
const styleDeclarations = (tag: string): CssDeclarations => {
  const raw = attr(tag, 'style');
  return raw ? parseDeclarations(raw) : new Map();
};

/** A fill/stroke declaration as a colour, `null` for no paint, or undefined when absent. */
const resolvePaint = (raw: string | undefined): string | null | undefined => {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  // `inherit` leaves the inherited value untouched, and an empty declaration is
  // ignored by the cascade.
  if (!value || value.toLowerCase() === 'inherit') return undefined;
  const lower = value.toLowerCase();
  // `none` and a paint server both mean there is no solid colour to import.
  // Treating either as black would flood every stroked outline with fill.
  if (lower === 'none' || lower === 'transparent' || lower.startsWith('url(')) return null;
  return value;
};

/** A `stroke-width` declaration in user units, or undefined when absent/invalid. */
const resolveStrokeWidth = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value || value.toLowerCase() === 'inherit' || value.endsWith('%')) return undefined;
  const width = parseFloat(value);
  return Number.isFinite(width) && width >= 0 ? width : undefined;
};

/**
 * Fold one element's own declarations onto the paint inherited from its
 * ancestors. Presentation attributes and inline styles are inherited through
 * the group chain, exactly like `fill`, `stroke` and `stroke-width` in SVG.
 */
const applyPaint = (
  inherited: ResolvedPaint,
  name: string,
  tag: string,
  sheet: CompiledStyleSheet
): ResolvedPaint => {
  const style = styleDeclarations(tag);
  const fill = resolvePaint(winningDeclaration(name, tag, style, sheet, 'fill'));
  const stroke = resolvePaint(winningDeclaration(name, tag, style, sheet, 'stroke'));
  const strokeWidth = resolveStrokeWidth(
    winningDeclaration(name, tag, style, sheet, 'stroke-width')
  );
  return {
    fill: fill === undefined ? inherited.fill : fill,
    stroke: stroke === undefined ? inherited.stroke : stroke,
    strokeWidth: strokeWidth === undefined ? inherited.strokeWidth : strokeWidth,
  };
};

/** `points="0,0 10,0 10,10"` as a path-data string. */
const pointsToPathData = (points: string, close: boolean): string => {
  const numbers = points.trim().split(/[\s,]+/).map(parseFloat).filter(Number.isFinite);
  if (numbers.length < 4) return '';
  let d = `M${numbers[0]},${numbers[1]}`;
  for (let i = 2; i + 1 < numbers.length; i += 2) d += ` L${numbers[i]},${numbers[i + 1]}`;
  return close ? `${d} Z` : d;
};

/** A rounded rect as path data, so one code path covers every primitive. */
const rectPathData = (tag: string): string => {
  const x = numAttr(tag, 'x');
  const y = numAttr(tag, 'y');
  const w = numAttr(tag, 'width');
  const h = numAttr(tag, 'height');
  if (!(w > 0) || !(h > 0)) return '';
  const rx = Math.min(numAttr(tag, 'rx', numAttr(tag, 'ry')), w / 2);
  const ry = Math.min(numAttr(tag, 'ry', rx), h / 2);
  if (!(rx > 0) && !(ry > 0)) {
    return `M${x},${y} H${x + w} V${y + h} H${x} Z`;
  }
  return (
    `M${x + rx},${y} H${x + w - rx} A${rx},${ry} 0 0 1 ${x + w},${y + ry}` +
    ` V${y + h - ry} A${rx},${ry} 0 0 1 ${x + w - rx},${y + h}` +
    ` H${x + rx} A${rx},${ry} 0 0 1 ${x},${y + h - ry}` +
    ` V${y + ry} A${rx},${ry} 0 0 1 ${x + rx},${y} Z`
  );
};

/** An ellipse as two arcs — one `A` cannot describe a full ellipse. */
const ellipsePathData = (cx: number, cy: number, rx: number, ry: number): string =>
  !(rx > 0) || !(ry > 0)
    ? ''
    : `M${cx - rx},${cy} A${rx},${ry} 0 1 0 ${cx + rx},${cy} A${rx},${ry} 0 1 0 ${cx - rx},${cy} Z`;

/** Path data for one element tag, or '' when it draws nothing translatable. */
const tagPathData = (name: string, tag: string): string => {
  switch (name) {
    case 'path':
      return attr(tag, 'd') || '';
    case 'rect':
      return rectPathData(tag);
    case 'circle': {
      const r = numAttr(tag, 'r');
      return ellipsePathData(numAttr(tag, 'cx'), numAttr(tag, 'cy'), r, r);
    }
    case 'ellipse':
      return ellipsePathData(
        numAttr(tag, 'cx'),
        numAttr(tag, 'cy'),
        numAttr(tag, 'rx'),
        numAttr(tag, 'ry')
      );
    case 'line':
      return `M${numAttr(tag, 'x1')},${numAttr(tag, 'y1')} L${numAttr(tag, 'x2')},${numAttr(tag, 'y2')}`;
    case 'polyline':
      return pointsToPathData(attr(tag, 'points') || '', false);
    case 'polygon':
      return pointsToPathData(attr(tag, 'points') || '', true);
    default:
      return '';
  }
};

/**
 * Parse an SVG document into shapes, in the source's own coordinate space.
 *
 * Shape `transform` attributes and those on ancestor `<g>` (or nested `<svg>`)
 * elements are folded into the node geometry, and inherited paint is resolved
 * down the same chain. The scanner keeps a stack of group frames because this
 * module also runs on the server, where there is no DOM/`DOMParser` to inherit
 * transforms or paint for us.
 */
export const parseSvgDocument = (svg: string): SvgImportResult => {
  const shapes: ImportedShape[] = [];
  const skipped: string[] = [];
  const tokens = Array.from(svgTags(svg));
  const sheet = compileStyleSheet(svg);

  const root = tokens.find((token) => !token.closing && token.name === 'svg')?.raw ?? '';
  const viewBoxRaw = attr(root, 'viewBox');
  let viewBox: SvgImportResult['viewBox'] = null;
  if (viewBoxRaw) {
    const parts = viewBoxRaw.trim().split(/[\s,]+/).map(parseFloat);
    // Reject a malformed origin too: otherwise a non-numeric min-x/min-y would
    // flow into the translation as NaN and make every imported element vanish.
    if (
      parts.length === 4 &&
      parts.every(Number.isFinite) &&
      parts[2] > 0 &&
      parts[3] > 0
    ) {
      viewBox = { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] };
    }
  }
  if (!viewBox) {
    const w = numAttr(root, 'width');
    const h = numAttr(root, 'height');
    if (w > 0 && h > 0) viewBox = { minX: 0, minY: 0, width: w, height: h };
  }

  const groups: {
    name: string;
    matrix: SvgMatrix;
    hidden: boolean;
    paint: ResolvedPaint;
  }[] = [];
  // Open frame indices per element name, so a closing tag finds its nearest
  // matching ancestor without rescanning the whole stack. Valid documents nest
  // deeply, and an O(depth) lookup per close makes the parse quadratic.
  const openByName = new Map<string, number[]>();
  let hiddenDepth = 0;
  const currentMatrix = (): SvgMatrix =>
    groups.length ? groups[groups.length - 1].matrix : IDENTITY;
  const currentPaint = (): ResolvedPaint =>
    groups.length ? groups[groups.length - 1].paint : INITIAL_PAINT;

  for (const token of tokens) {
    const { name, raw: tag, closing, selfClosing } = token;

    if (closing) {
      // The top frame is the common case (well-formed nesting). A mismatched
      // close falls back to the name index, which still finds the nearest
      // matching ancestor. Either way every frame is pushed and removed once,
      // so the scan stays linear instead of rebuilding the name list per close.
      let index = groups.length - 1;
      if (index < 0 || groups[index].name !== name) {
        const indices = openByName.get(name);
        index = indices?.length ? indices[indices.length - 1] : -1;
      }
      // Drop the matching frame (and any malformed unclosed children with it).
      if (index !== -1) {
        for (let i = groups.length - 1; i >= index; i--) {
          if (groups[i].hidden) hiddenDepth -= 1;
          const indices = openByName.get(groups[i].name);
          if (indices) {
            indices.pop();
            if (!indices.length) openByName.delete(groups[i].name);
          }
        }
        groups.length = index;
      }
      continue;
    }

    const hidden = hiddenDepth > 0;
    const unsupported = UNSUPPORTED.includes(name);
    // Unsupported containers are not rendered as shape geometry either, so
    // their children must not leak into the import (for example HTML inside
    // `<foreignObject>`, or a `<rect>` inside a `<text>` fallback).
    const subtreeHidden = hidden || NON_RENDERED.has(name) || unsupported;
    if (!hidden && unsupported && !skipped.includes(name)) {
      // Disclose a visible element the importer cannot express. A defined
      // `symbol` is still reported in case a later `<use>` refers to it.
      skipped.push(name);
    }

    let matrix = currentMatrix();
    if (!subtreeHidden) {
      const parsedTransform = parseTransform(attr(tag, 'transform'));
      if (parsedTransform === null && !skipped.includes('transform')) {
        // Never import an untransformed shape as an unqualified success.
        skipped.push('transform');
      }
      matrix = multiply(currentMatrix(), parsedTransform ?? IDENTITY);

      const d = tagPathData(name, tag);
      if (d) {
        const paintState = applyPaint(currentPaint(), name, tag, sheet);
        if (
          paintState.stroke !== null &&
          !isConformal(matrix) &&
          !skipped.includes('transform')
        ) {
          // One stroke width cannot represent a non-uniform scale or a skew.
          skipped.push('transform');
        }
        for (const sub of parseSvgPathData(d)) {
          shapes.push({
            nodes: transformPathNodes(sub.nodes, matrix),
            closed: sub.closed,
            // `null` is an explicit `none` (or a paint server we cannot import);
            // anything else, including the inherited initial black, is a colour.
            fill: paintState.fill ?? undefined,
            stroke: paintState.stroke ?? undefined,
            strokeWidth:
              paintState.strokeWidth === undefined
                ? undefined
                : paintState.strokeWidth * matrixScale(matrix),
          });
        }
      }
    }

    // Only containers contribute a transform (and inherited paint) to their
    // children. A sloppy, never-closed shape tag must not leak either onto
    // later siblings.
    if (!SHAPE_TAGS.includes(name) && !selfClosing) {
      groups.push({
        name,
        matrix: subtreeHidden ? currentMatrix() : matrix,
        hidden: subtreeHidden,
        paint: subtreeHidden ? currentPaint() : applyPaint(currentPaint(), name, tag, sheet),
      });
      const indices = openByName.get(name);
      if (indices) indices.push(groups.length - 1);
      else openByName.set(name, [groups.length - 1]);
      if (subtreeHidden) hiddenDepth += 1;
    }
  }

  for (const unsupported of sheet.unsupported) {
    if (!skipped.includes(unsupported)) skipped.push(unsupported);
  }

  return { shapes, viewBox, skipped };
};

export interface ImportedPathElement {
  type: 'path';
  x: number;
  y: number;
  width: number;
  height: number;
  nodes: DesignerPathNode[];
  closed: boolean;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
}

/**
 * Every shape in an SVG as `path` elements, laid out inside `box`.
 *
 * Positions are preserved RELATIVE TO EACH OTHER — the whole drawing is scaled
 * as one, so a logo's parts stay where they belong instead of each shape being
 * normalised into the same box.
 */
export const svgToPathElements = (
  svg: string,
  box: { x: number; y: number; width: number; height: number }
): { elements: ImportedPathElement[]; skipped: string[] } => {
  const { shapes, viewBox, skipped } = parseSvgDocument(svg);
  if (!shapes.length) return { elements: [], skipped };

  // Source extent: the viewBox (including a nonzero origin) when there is one,
  // otherwise the union of the shapes — a hand-written SVG often has neither
  // viewBox nor dimensions.
  let sourceWidth = viewBox?.width ?? 0;
  let sourceHeight = viewBox?.height ?? 0;
  let originX = viewBox?.minX ?? 0;
  let originY = viewBox?.minY ?? 0;
  if (!sourceWidth || !sourceHeight) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const shape of shapes) {
      const b = pathBounds(shape.nodes);
      if (!b) continue;
      minX = Math.min(minX, b.minX);
      minY = Math.min(minY, b.minY);
      maxX = Math.max(maxX, b.maxX);
      maxY = Math.max(maxY, b.maxY);
    }
    if (!Number.isFinite(minX)) return { elements: [], skipped };
    originX = minX;
    originY = minY;
    sourceWidth = Math.max(1, maxX - minX);
    sourceHeight = Math.max(1, maxY - minY);
  }

  // Uniform, so nothing is distorted; centred in the box like a `contain` fit.
  const scale = Math.min(box.width / sourceWidth, box.height / sourceHeight);
  const offsetX = box.x + (box.width - sourceWidth * scale) / 2;
  const offsetY = box.y + (box.height - sourceHeight * scale) / 2;

  const elements: ImportedPathElement[] = [];
  for (const shape of shapes) {
    const placed = scalePathNodes(
      translatePathNodes(shape.nodes, -originX, -originY),
      scale,
      scale
    );
    const normalised = normalisePathToBox(placed);
    if (!normalised) continue;
    elements.push({
      type: 'path',
      x: offsetX + normalised.x,
      y: offsetY + normalised.y,
      width: normalised.width,
      height: normalised.height,
      nodes: normalised.nodes,
      closed: shape.closed,
      fill: shape.fill,
      stroke: shape.stroke,
      strokeWidth: shape.strokeWidth ? shape.strokeWidth * scale : undefined,
    });
  }

  return { elements, skipped };
};
