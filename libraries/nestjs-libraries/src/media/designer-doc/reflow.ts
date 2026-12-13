import { CHANNEL_PRESETS } from '@postmill-ai/nestjs-libraries/integrations/social/channel-presets';
import { getEnforcedSafeZones } from './safe-zones';
import type { DesignerBackground, DesignerElement } from './designer-doc.schema';
import { subjectPointToFocalPoint } from './focal-point';
import { computeCoverCrop } from './media-geometry';
import { scalePathNodes } from './path-geometry';

// Scale (natW × natH) down to fit inside (maxW × maxH) using a single uniform
// factor, so the image's real aspect ratio (and orientation) is preserved.
export const fitWithin = (
  natW: number,
  natH: number,
  maxW: number,
  maxH: number
) => {
  const scale = Math.min(maxW / natW, maxH / natH, 1);
  return { width: Math.round(natW * scale), height: Math.round(natH * scale) };
};

export type Anchor =
  | 'top-left' | 'top-center' | 'top-right'
  | 'center-left' | 'center' | 'center-right'
  | 'bottom-left' | 'bottom-center' | 'bottom-right';

export const deriveAnchor = (
  el: DesignerElement,
  source: { width: number; height: number }
): Anchor => {
  if (el.anchor) return el.anchor;
  const cx = el.x + el.width / 2;
  const cy = el.y + el.height / 2;
  const h =
    cx < source.width * 0.33 ? 'left' : cx > source.width * 0.67 ? 'right' : 'center';
  const v =
    cy < source.height * 0.33 ? 'top' : cy > source.height * 0.67 ? 'bottom' : 'center';
  if (h === 'left' && v === 'top') return 'top-left';
  if (h === 'center' && v === 'top') return 'top-center';
  if (h === 'right' && v === 'top') return 'top-right';
  if (h === 'left' && v === 'center') return 'center-left';
  if (h === 'right' && v === 'center') return 'center-right';
  if (h === 'left' && v === 'bottom') return 'bottom-left';
  if (h === 'center' && v === 'bottom') return 'bottom-center';
  if (h === 'right' && v === 'bottom') return 'bottom-right';
  return 'center';
};

const anchorX = (anchor: Anchor, targetW: number, w: number): number => {
  if (anchor.includes('left')) return 0;
  if (anchor.includes('right')) return targetW - w;
  return (targetW - w) / 2;
};

const anchorY = (anchor: Anchor, targetH: number, h: number): number => {
  if (anchor.includes('top')) return 0;
  if (anchor.includes('bottom')) return targetH - h;
  return (targetH - h) / 2;
};

export interface GroupBox {
  x: number;
  y: number;
  width: number;
  height: number;
  /**
   * Anchor shared by EVERY member of the group — a placement CONTRACT that
   * survives the reflow (the composer stamps one on a plan-positioned badge).
   *
   * An anchor on a SINGLE member is incidental (a previous per-element reflow
   * left it there) and must never re-split the pair, so it is ignored in
   * favour of the combined bbox. Only unanimity counts as deliberate.
   */
  anchor?: Anchor;
}

/**
 * `originId`s the composer gives its solid layout panels. An element sitting
 * inside one of these reflows against the PANEL, not the canvas — see
 * `computeContainerBoxes`.
 */
export const PANEL_ORIGIN_IDS = new Set([
  'split-panel-bg',
  'editorial-sidebar-bg',
]);

/**
 * A box is treated as FILLING its container (and therefore follows the
 * container's per-axis width) rather than being content-sized, once it spans
 * this much of the container. The composer's panel copy boxes span
 * `panelW - 2·margin` ≈ 78%; a badge chip or a text-sized CTA button is well
 * under half.
 */
export const CONTAINER_FILL_RATIO = 0.7;

/**
 * Scale a pixel-valued STYLE (corner radius, stroke width, shadow offset,
 * tracking) by the factor the element's own size took. A non-zero value never
 * collapses to nothing — a 1px hairline is still a hairline — but an authored
 * `0` stays `0`, and a negative value (tight letter-spacing, an up/left shadow
 * offset) keeps its sign.
 */
export const scalePx = (value: number, factor: number): number => {
  if (!Number.isFinite(value) || value === 0) return value;
  return Math.sign(value) * Math.max(1, Math.round(Math.abs(value) * factor));
};

// Generic minimum dimension for a reflowed element — anything thinner reads as
// a degenerate sliver.
const MIN_DIMENSION_PX = 10;
// …except a hairline rule (a CTA underline bar, a thin divider): a source
// dimension already under the generic floor is intentionally thin, and pushing
// it up to 10px turns a 2px rule into a slab sitting across the copy.
const HAIRLINE_FLOOR_PX = 2;

/**
 * The MOVE UNIT an element belongs to: its explicit `groupId`, or the slot id
 * it shares with its `${slotId}-bg` / `${slotId}-underline` companions.
 * Ungrouped elements key on their own `originId` — a group of one. Elements
 * with neither carry no group semantics.
 *
 * Shared by the composer's overlap guard and the doc validator's bounds clamp:
 * two passes that disagree about what moves together tear a badge label off
 * its pill (a live clamp put the label at y=80 and left the pill at 54).
 */
export const groupKeyOf = (
  el: Pick<DesignerElement, 'groupId' | 'originId'>
): string | undefined => {
  if (el.groupId) return el.groupId;
  const origin = el.originId;
  if (!origin) return undefined;
  if (origin.endsWith('-bg')) return origin.slice(0, -'-bg'.length);
  if (origin.endsWith('-underline')) {
    return origin.slice(0, -'-underline'.length);
  }
  return origin;
};

/**
 * Combined bounding boxes of every `groupId` present in `elements` — the
 * shared anchor frame a CTA/badge pair is reflowed through so the pair keeps
 * its relative offsets instead of each element anchoring independently.
 */
export const computeGroupBoxes = (
  elements: DesignerElement[],
  source?: { width: number; height: number }
): Map<string, GroupBox> => {
  const boxes = new Map<string, GroupBox>();
  const isFullBleed = (el: DesignerElement) =>
    !!source && (el.width >= source.width * 0.95 || el.height >= source.height * 0.95);
  for (const el of elements) {
    if (!el.groupId || el.type === 'group') continue;
    if (isFullBleed(el)) continue;
    const box = boxes.get(el.groupId);
    if (!box) {
      boxes.set(el.groupId, {
        x: el.x,
        y: el.y,
        width: el.width,
        height: el.height,
      });
      continue;
    }
    const right = Math.max(box.x + box.width, el.x + el.width);
    const bottom = Math.max(box.y + box.height, el.y + el.height);
    box.x = Math.min(box.x, el.x);
    box.y = Math.min(box.y, el.y);
    box.width = right - box.x;
    box.height = bottom - box.y;
  }
  // Unanimous-anchor pass — see `GroupBox.anchor`. `null` marks a group that
  // has been disqualified (a member without an anchor, or a disagreement).
  const consensus = new Map<string, Anchor | null>();
  for (const el of elements) {
    if (!el.groupId || el.type === 'group') continue;
    const seen = consensus.get(el.groupId);
    if (seen === null) continue;
    if (!el.anchor || (seen !== undefined && seen !== el.anchor)) {
      consensus.set(el.groupId, null);
      continue;
    }
    consensus.set(el.groupId, el.anchor);
  }
  const containers = new Map<string, DesignerElement>();
  for (const el of elements) {
    if (el.type === 'group' && el.id) containers.set(el.id, el);
  }
  const folders = new Map<string, DesignerElement[]>();
  for (const el of elements) {
    if (el.type === 'group') continue;
    let root: string | undefined;
    const seen = new Set<string>();
    let parentId = el.parentId;
    while (parentId && containers.has(parentId) && !seen.has(parentId)) {
      seen.add(parentId);
      root = parentId;
      parentId = containers.get(parentId)?.parentId;
    }
    if (!root) continue;
    const members = folders.get(root);
    if (members) members.push(el);
    else folders.set(root, [el]);
  }
  for (const members of folders.values()) {
    const sized = members.filter((el) => !isFullBleed(el));
    if (!sized.length) continue;
    const x = Math.min(...sized.map((el) => el.x));
    const y = Math.min(...sized.map((el) => el.y));
    const right = Math.max(...sized.map((el) => el.x + el.width));
    const bottom = Math.max(...sized.map((el) => el.y + el.height));
    const groupIds = new Set(
      members.filter((el) => el.groupId).map((el) => el.groupId as string)
    );
    const mixed = groupIds.size > 1;
    const folderAnchor =
      mixed && sized.every((el) => el.anchor && el.anchor === sized[0].anchor)
        ? sized[0].anchor
        : null;
    for (const groupId of groupIds) {
      if (mixed) consensus.set(groupId, folderAnchor ?? null);
      else if (consensus.get(groupId)) continue;
      const existing = boxes.get(groupId);
      const left = existing ? Math.min(existing.x, x) : x;
      const top = existing ? Math.min(existing.y, y) : y;
      boxes.set(groupId, {
        x: left,
        y: top,
        width: (existing ? Math.max(existing.x + existing.width, right) : right) - left,
        height: (existing ? Math.max(existing.y + existing.height, bottom) : bottom) - top,
      });
    }
  }
  for (const [groupId, anchor] of consensus) {
    const box = boxes.get(groupId);
    if (anchor && box) box.anchor = anchor;
  }
  return boxes;
};

/**
 * Share of `inner`'s own area that lies inside `outer` — the containment test
 * used for panel membership.
 *
 * STRICT containment is too brittle to decide where copy belongs: a live
 * 1584×396 sidebar had its headline clamped 59px past the panel edge by the
 * doc validator, failed containment by that 59px, got no container and reflowed
 * against the CANVAS — the seeded story then spanned `x=0 w=1080` across an
 * empty sidebar. A box that is overwhelmingly inside a panel IS in that panel.
 */
export const boxOverlapRatio = (
  inner: { x: number; y: number; width: number; height: number },
  outer: { x: number; y: number; width: number; height: number }
): number => {
  const area = inner.width * inner.height;
  if (!(area > 0)) return 0;
  const w = Math.min(inner.x + inner.width, outer.x + outer.width) -
    Math.max(inner.x, outer.x);
  const h = Math.min(inner.y + inner.height, outer.y + outer.height) -
    Math.max(inner.y, outer.y);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / area;
};

/** Area share of itself a box must have inside a container to count as living
 *  in it — see `boxOverlapRatio`. */
export const CONTAINED_RATIO = 0.8;

/**
 * Map every element that lives INSIDE a composer layout panel
 * (`split-panel-bg`, `editorial-sidebar-bg`) to that panel's source-space
 * rect.
 *
 * The panel itself matches `fullBleedShape` and so scales PER-AXIS, while its
 * contents take the uniform (min-axis) branch: on a 1080²→1200×675 reflow the
 * panel widened 497→552 while the copy inside it shrank 389→243, opening a
 * 249px dead gutter against a 60px one on the other side. Elements handed a
 * container reflow their horizontal geometry through the panel's transform
 * instead of the canvas's.
 */
export const computeContainerBoxes = (
  elements: DesignerElement[]
): Map<DesignerElement, GroupBox> => {
  const panels = elements.filter(
    (el) => !!el.originId && PANEL_ORIGIN_IDS.has(el.originId)
  );
  const boxes = new Map<DesignerElement, GroupBox>();
  if (!panels.length) return boxes;
  for (const el of elements) {
    if (panels.includes(el)) continue;
    const panel = panels.find((p) => boxOverlapRatio(el, p) >= CONTAINED_RATIO);
    if (panel) {
      boxes.set(el, {
        x: panel.x,
        y: panel.y,
        width: panel.width,
        height: panel.height,
      });
    }
  }
  return boxes;
};

/**
 * The canvas size a px type scale is derived from — the GEOMETRIC MEAN of the
 * two sides, never the short edge.
 *
 * `Math.min(w, h)` is what a channel variant used to be typeset for, and it is
 * the root cause of "the secondary formats are not adjusted to the aspect
 * ratio": a 1200×675 seeded from a 1080² carries 11% MORE width and got type
 * sized for 675 — a lone 41px headline in a 432px panel. The geometric mean
 * moves with both sides (1080² → 1080 unchanged, 1200×675 → 900), so re-fitting
 * a design onto a wider canvas grows the type instead of shrinking it.
 *
 * `typeBudget` is the VERTICAL BUDGET of the design's copy stack, as a multiple
 * of the canvas HEIGHT: the stack has to fit, and on a 4:1 banner the geometric
 * mean sizes a headline whose headline+subhead+CTA rhythm no longer does. It
 * replaces a layout-blind √-aspect cap that suppressed EVERY canvas past 2:1 by
 * the same amount regardless of what was standing on it — and, being the weaker
 * of the two rules, always won over the composer's real layout-aware budget.
 * A caller with no layout knowledge (the manual designer, a bare reflow) omits
 * it and gets the plain geometric mean.
 *
 * Never returns less than the short edge, so no canvas is ever typeset SMALLER
 * than it was before this basis existed.
 */
export const typeBasisPx = (
  width: number,
  height: number,
  typeBudget?: number
): number => {
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  if (!(short > 0) || !Number.isFinite(long)) return short;
  const geometric = Math.sqrt(short * long);
  if (!(typeof typeBudget === 'number' && typeBudget > 0)) return geometric;
  return Math.max(short, Math.min(geometric, height * typeBudget));
};

/** A canvas the type basis is derived for. `typeBudget` (see `typeBasisPx`) is
 *  a property of the DESIGN, not of one canvas — the composer stamps it on the
 *  outputs it composes and `addOutput` carries it onto every seeded format, so
 *  both sides of a re-fit are measured with the same rule. */
export interface TypeBasisCanvas {
  width: number;
  height: number;
  typeBudget?: number;
}

/**
 * The factor a px value authored against `source` takes to be re-fit onto
 * `target`. THE single basis for every cross-output type/size adjustment —
 * seeding (`smartReflow`), linked propagation (`applyLinked`), shared-scope
 * critic fixes and the conductor's variant re-fit all route through it, so a
 * later pass can never silently re-impose the old `min(scaleX, scaleY)` and
 * undo the per-format typography.
 *
 * BOTH canvases are measured with the design's own vertical budget — a hero
 * banner that COMPOSED at 486 must not seed its siblings from 792.
 */
export const typeScaleRatio = (
  source: TypeBasisCanvas,
  target: TypeBasisCanvas
): number => {
  const budget = source.typeBudget ?? target.typeBudget;
  const from = typeBasisPx(source.width, source.height, budget);
  if (!(from > 0)) return 1;
  return typeBasisPx(target.width, target.height, budget) / from;
};

/**
 * Canvas frame: every layout insets its copy by this share of the canvas TYPE
 * BASIS. RE-DERIVED per canvas (never scaled across formats) so a re-fit
 * output's frame reads evenly on all four sides.
 */
export const CANVAS_MARGIN_RATIO = 0.05;

/**
 * The margin a canvas is framed with.
 *
 * Off the TYPE BASIS, not the short edge: `min(w, h) * 0.05` gave a 1584×396
 * banner a 20px (1.26% of its width) frame — the copy ran nearly edge to edge
 * on the long axis while the same rule left a 54px frame on a square. The
 * second term keeps a margin from eating the short axis of an extreme canvas.
 */
export const canvasMarginPx = (width: number, height: number): number =>
  Math.min(
    Math.round(typeBasisPx(width, height) * CANVAS_MARGIN_RATIO),
    Math.round(Math.min(width, height) * 0.1)
  );

/**
 * Role-aware minimum legible font size on a canvas: a badge/CTA group label
 * (anything carrying a reflow `groupId`) floors at 12px scaled with the
 * canvas's short side (1080 basis); other text keeps the flat 10px floor.
 * Shared with the composer's text-fit clamps so repeated clamp passes can
 * never ratchet a label below legibility.
 */
export const roleFontFloorPx = (
  el: Pick<DesignerElement, 'groupId'>,
  canvasW: number,
  canvasH: number
): number =>
  el.groupId
    ? Math.max(10, Math.round((12 * Math.min(canvasW, canvasH)) / 1080))
    : 10;

export const scaleRichTextRunFontSize = (
  fontSize: number,
  factor: number,
  floor: number
): number =>
  Math.max(Math.min(fontSize, floor), Math.round(fontSize * factor));

/**
 * Synthetic shared anchor frames for copy stacks: text units in the same
 * column — x-ranges overlapping ≥60% of the narrower box — within a normal
 * stack rhythm (vertical gap ≤8% of the source height) reflow through one
 * combined frame, exactly like `computeGroupBoxes` members. Seeded copies opt
 * into longer continuous same-column stacks; separate outer bands stay apart.
 * Without this,
 * `deriveAnchor`'s thirds-bucketing can split a stack whose members straddle a
 * 0.33 boundary onto different anchors, tearing a subhead hundreds of px away
 * from its headline on aspect change.
 *
 * Stack membership is computed over GROUP boxes: a grouped pair (a CTA label +
 * its pill/underline) collapses to one unit and joins the stack like any
 * ungrouped text. Excluding grouped elements structurally dropped every CTA
 * out of its stack and into a different anchor bucket, leaving a dead vertical
 * band between the copy and the button on aspect change. Every member of a
 * joined group maps to the stack frame, so the pair still moves as one.
 */
export const computeTextStackBoxes = (
  elements: DesignerElement[],
  source: { width: number; height: number },
  includeLargeGaps = false
): Map<DesignerElement, GroupBox> => {
  const groupBoxes = computeGroupBoxes(elements);
  // One stackable unit = an ungrouped visible text, or a whole group that
  // carries visible text (its combined bbox, so a pill/underline rides along).
  const units: { box: GroupBox; members: DesignerElement[] }[] = [];
  const seenGroups = new Set<string>();
  for (const el of elements) {
    if (el.groupId) {
      if (seenGroups.has(el.groupId)) continue;
      const box = groupBoxes.get(el.groupId);
      if (!box) continue;
      // A unit carrying a unanimous, deliberately-authored anchor places
      // ITSELF (see `GroupBox.anchor`). Folding it into a copy stack would
      // override that contract with the stack's shared frame — which is
      // exactly how a plan-positioned badge lost its corner: the badge sits
      // one stack-gap above the headline in a panel, joined the copy stack,
      // and got dragged to the stack's left edge on aspect change.
      if (box.anchor) {
        seenGroups.add(el.groupId);
        continue;
      }
      const members = elements.filter((m) => m.groupId === el.groupId);
      // A lockup instance (a CTA composed as one symbol) stands for its
      // label here: its text lives in the definition's overrides, but it is
      // still the copy unit that must ride the stack — excluding it drops the
      // CTA out of its column exactly like the ungrouped-pair bug above.
      if (
        !members.some(
          (m) => (m.type === 'text' || m.type === 'symbol') && !m.hidden
        )
      )
        continue;
      seenGroups.add(el.groupId);
      units.push({ box, members });
      continue;
    }
    if (el.type !== 'text' || el.hidden) continue;
    units.push({
      box: { x: el.x, y: el.y, width: el.width, height: el.height },
      members: [el],
    });
  }
  units.sort((a, b) => a.box.y - b.box.y);
  const result = new Map<DesignerElement, GroupBox>();
  const maxGap = source.height * 0.08;
  const sameColumn = (a: GroupBox, b: GroupBox): boolean => {
    const overlap =
      Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    return overlap >= 0.6 * Math.min(a.width, b.width);
  };
  const verticalBand = (box: GroupBox) => {
    const center = box.y + box.height / 2;
    return center < source.height / 3 ? 'top' : center > source.height * 2 / 3 ? 'bottom' : 'center';
  };
  const joinsPrevious = (prev: GroupBox, next: GroupBox): boolean => {
    if (!sameColumn(prev, next)) return false;
    const gap = next.y - (prev.y + prev.height);
    if (gap <= maxGap) return true;
    if (!includeLargeGaps || gap < 0) return false;
    return gap <= source.height * 0.25 || verticalBand(prev) === verticalBand(next);
  };
  let stack: typeof units = [];
  const flush = () => {
    if (stack.length >= 2) {
      const right = Math.max(...stack.map((m) => m.box.x + m.box.width));
      const bottom = Math.max(...stack.map((m) => m.box.y + m.box.height));
      const x = Math.min(...stack.map((m) => m.box.x));
      const y = Math.min(...stack.map((m) => m.box.y));
      const box: GroupBox = { x, y, width: right - x, height: bottom - y };
      for (const unit of stack) {
        for (const member of unit.members) result.set(member, box);
      }
    }
    stack = [];
  };
  for (const unit of units) {
    const prev = stack[stack.length - 1];
    if (
      !prev ||
      joinsPrevious(prev.box, unit.box)
    ) {
      stack.push(unit);
      continue;
    }
    flush();
    stack.push(unit);
  }
  flush();
  return result;
};

/**
 * Focal point for a cover image re-placed into a `boxW`x`boxH` box.
 *
 * `focalPoint` is BOX-ASPECT-DEPENDENT (it is the crop window's position in
 * the leftover slack), so inheriting it across an aspect change is wrong — a
 * value computed for a 583×1080 column crops somewhere else entirely in a
 * 648×675 tile. When the element carries the source-space subject centroid the
 * point is re-derived for the new box; otherwise the previous value is all
 * there is to go on.
 */
const coverFocalPoint = (
  el: Pick<
    DesignerElement,
    'subjectPoint' | 'naturalWidth' | 'naturalHeight' | 'focalPoint' | 'crop'
  >,
  boxW: number,
  boxH: number
): { x: number; y: number } => {
  if (el.subjectPoint && el.naturalWidth && el.naturalHeight) {
    return subjectPointToFocalPoint(
      el.subjectPoint,
      el.naturalWidth,
      el.naturalHeight,
      boxW,
      boxH
    );
  }
  if (el.crop && el.naturalWidth && el.naturalHeight) {
    const sourceWindow = computeCoverCrop(
      el.naturalWidth,
      el.naturalHeight,
      boxW,
      boxH,
      { x: 0.5, y: 0.5 }
    );
    const focalAxis = (start: number, size: number, sourceSize: number, windowSize: number) => {
      const slack = sourceSize - windowSize;
      if (slack <= 0) return 0.5;
      return Math.min(1, Math.max(0, (start + size / 2 - windowSize / 2) / slack));
    };
    return {
      x: focalAxis(el.crop.x, el.crop.width, el.naturalWidth, sourceWindow.width),
      y: focalAxis(el.crop.y, el.crop.height, el.naturalHeight, sourceWindow.height),
    };
  }
  return el.focalPoint || { x: 0.5, y: 0.5 };
};

/**
 * Re-place an output BACKGROUND on a new canvas.
 *
 * A full-bleed image background is cover-cropped exactly like an image
 * element, so its `focalPoint` is just as box-aspect-dependent — and a seeded
 * output inherited the primary's verbatim. When the background carries the
 * source-space subject centroid the point is re-derived here (same helper as
 * the element path); without it there is nothing better than what is stored,
 * so the background is returned untouched.
 */
export const reflowBackground = (
  bg: DesignerBackground | undefined,
  target: { width: number; height: number }
): DesignerBackground | undefined => {
  if (
    !bg ||
    bg.type !== 'image' ||
    !bg.subjectPoint ||
    !bg.naturalWidth ||
    !bg.naturalHeight
  ) {
    return bg;
  }
  return { ...bg, focalPoint: coverFocalPoint(bg, target.width, target.height) };
};

export const smartReflow = (
  el: DesignerElement,
  source: TypeBasisCanvas,
  target: TypeBasisCanvas & { formatId?: string },
  groupBox?: GroupBox,
  containerBox?: GroupBox
): Partial<DesignerElement> => {
  // A group container has no geometry of its own to re-fit: `groupBounds`
  // derives a folder's extent from its members and explicitly ignores the
  // container's stored box. Re-fitting it anyway is not just wasted work — the
  // minimum-size clamp below inflates a deliberately zero-sized container to
  // 2x2, which leaves a second, stale source of truth for the same geometry
  // sitting in the document waiting for someone to trust it.
  if (el.type === 'group') return {};

  const scaleX = target.width / source.width;
  const scaleY = target.height / source.height;
  const scale = Math.min(scaleX, scaleY);
  // Anything sized BY THE TYPE — every text box, icons, and the chip/pill/underline
  // grouped with a label — re-fits at the aspect-aware type basis rather than
  // the min-axis scale, so a wider canvas gets BIGGER copy instead of the same
  // design typeset for its short edge (see `typeScaleRatio`). Imagery, panels
  // and loose decorative shapes keep the uniform min-axis scale.
  const typeScale = typeScaleRatio(source, target);
  const contentScale = el.type === 'text' || el.type === 'icon' || el.groupId || (el.type === 'shape' && groupBox) ? typeScale : scale;

  // A grouped element (CTA label + pill/underline, badge + label) anchors as
  // ONE unit: the anchor is re-derived from the group's combined bbox (a
  // member's own stored anchor would re-split the pair) so every member is
  // placed by the same transform and their relative offsets survive. A
  // unanimous group anchor is the one exception — it is deliberate, so it
  // wins over the bbox derivation (see `GroupBox.anchor`).
  const anchor = groupBox
    ? groupBox.anchor ??
      deriveAnchor({ ...el, ...groupBox, anchor: undefined }, source)
    : deriveAnchor(el, source);
  let newW: number;
  let newH: number;
  let paintedMaskOffsetX = 0;
  let paintedMaskOffsetY = 0;
  const result: Partial<DesignerElement> = { anchor };

  // A shape that spans (≈) the full source canvas on an axis — split-panel
  // and editorial-sidebar background panels — must scale per-axis and keep
  // its fractional position like a cover image; the uniform scale below
  // would shrink a full-height panel into a floating rect on aspect change.
  const fullBleedShape =
    el.type === 'shape' &&
    (el.width >= source.width * 0.95 || el.height >= source.height * 0.95);

  // Elements sized/positioned per-axis (cover images, full-bleed shapes)
  // already track the canvas fractionally — a panel IS one of these, so it is
  // never re-homed into itself.
  const perAxis =
    fullBleedShape ||
    (el.type === 'image' &&
      (el.width >= source.width * 0.95 || el.height >= source.height * 0.95)) ||
    (!groupBox && el.type === 'image' && (el.fitMode || 'cover') === 'cover');
  const container = perAxis ? undefined : containerBox;
  // The container's own per-axis transform (identical to the transform the
  // panel shape itself takes above).
  const containerScaleX = container
    ? Math.max(1, Math.round(container.width * scaleX)) / container.width
    : scaleX;
  const containerFills = (box: { width: number }): boolean =>
    !!container && box.width >= container.width * CONTAINER_FILL_RATIO;
  /**
   * Place `box` (an element or its group/stack frame) horizontally inside the
   * container, preserving the alignment it was authored with: a box centred in
   * the panel stays centred, otherwise the TIGHTER of its two side insets is
   * the load-bearing margin and is what gets scaled. Deriving a left/right
   * bucket from thirds instead would flip alignment on a box that drifts
   * across a boundary.
   */
  const placeInContainer = (box: GroupBox, boxTargetW: number): number => {
    const c = container as GroupBox;
    const cx = Math.round(c.x * scaleX);
    const cw = Math.max(1, Math.round(c.width * scaleX));
    const left = box.x - c.x;
    const right = c.x + c.width - (box.x + box.width);
    const placed =
      Math.abs(left - right) <= c.width * 0.02
        ? cx + Math.round((cw - boxTargetW) / 2)
        : left <= right
        ? cx + Math.round(left * containerScaleX)
        : cx + cw - Math.round(right * containerScaleX) - boxTargetW;
    // A box handed a container belongs INSIDE it. The source inset can arrive
    // NEGATIVE — the doc validator clamps text into the title-safe area, and
    // on a wide banner that pushed a sidebar's headline 59px past the panel
    // edge — and scaling that up onto the new canvas would carry the escape
    // across every format instead of ending it here.
    if (boxTargetW > cw) return placed;
    return Math.min(Math.max(placed, cx), cx + cw - boxTargetW);
  };

  // Hairline rules keep a 2px floor instead of the generic 10px one: a CTA
  // underline bar (or any dimension already under the floor at source) is
  // deliberately thin, and the generic floor fattens a 2px rule 5×.
  const isUnderlineRule =
    el.type === 'shape' && !!el.originId?.endsWith('-underline');
  const scaleDim = (src: number, factor: number): number =>
    Math.max(
      isUnderlineRule || src < MIN_DIMENSION_PX
        ? HAIRLINE_FLOOR_PX
        : MIN_DIMENSION_PX,
      Math.round(src * factor)
    );

  if (el.type === 'image') {
    const mode = el.mask ? 'cover' : el.fitMode || 'cover';
    if (mode === 'cover') {
      // Cover images keep their template-assigned box, scaled per-axis to the
      // target canvas (the render-time cover-crop handles aspect). Sizing to
      // the full target here turned partial-area covers — e.g. a split-panel
      // image column — into full-canvas backgrounds on seeded outputs,
      // burying the panel and copy under the image.
      const frameW = scaleDim(el.width, scaleX);
      const frameH = scaleDim(el.height, scaleY);
      newW = frameW;
      newH = frameH;
      if (el.maskSrc) {
        const uniformScale = Math.min(frameW / el.width, frameH / el.height);
        newW = scaleDim(el.width, uniformScale);
        newH = scaleDim(el.height, uniformScale);
        paintedMaskOffsetX = Math.round((frameW - newW) / 2);
        paintedMaskOffsetY = Math.round((frameH - newH) / 2);
      }
      result.width = newW;
      result.height = newH;
      result.fitMode = mode;
      result.focalPoint = coverFocalPoint(el, newW, newH);
      if (!el.maskSrc && el.crop && (el.mask || !el.groupId)) {
        const inner = computeCoverCrop(el.crop.width, el.crop.height, newW, newH);
        result.crop = {
          x: el.crop.x + inner.x,
          y: el.crop.y + inner.y,
          width: inner.width,
          height: inner.height,
        };
      }
    } else if (mode === 'contain') {
      if (perAxis) {
        // Full-canvas contain media keeps the established target fit. Its frame
        // is centered below so landscape and portrait assets never pin left/top.
        const fitted = fitWithin(
          el.naturalWidth || el.width || source.width,
          el.naturalHeight || el.height || source.height,
          target.width,
          target.height
        );
        newW = fitted.width;
        newH = fitted.height;
        result.focalPoint = el.focalPoint || { x: 0.5, y: 0.5 };
      } else {
        // A small logo keeps its relationship to nearby copy instead of being
        // re-fitted into a canvas-sized frame.
        newW = scaleDim(el.width, scale);
        newH = scaleDim(el.height, scale);
      }
      result.width = newW;
      result.height = newH;
      result.fitMode = mode;
    } else {
      newW = scaleDim(el.width, scaleX);
      newH = scaleDim(el.height, scaleY);
      result.width = newW;
      result.height = newH;
    }
  } else if (fullBleedShape) {
    newW = scaleDim(el.width, scaleX);
    newH = scaleDim(el.height, scaleY);
    result.width = newW;
    result.height = newH;
  } else {
    // Inside a panel, a box that FILLS its container is a container itself —
    // a wrap frame authored against the panel's margins — so it follows the
    // panel's per-axis width instead of shrinking away from those margins.
    // Grouped composites (badge chip + label, CTA button + label) are authored
    // as one content-sized unit and stay uniform, so a label can never outgrow
    // its chip. Height and fontSize are ALWAYS uniform: text must not stretch.
    const widthFactor =
      container && !el.groupId && containerFills(el)
        ? containerScaleX
        : contentScale;
    newW = scaleDim(el.width, widthFactor);
    newH = scaleDim(el.height, contentScale);
    result.width = newW;
    result.height = newH;

    // Role-aware floor: a badge/CTA group label must stay legible — 12px
    // at a 1080 canvas (scaled with the output), vs the flat 10px floor
    // for ungrouped text.
    const floor = roleFontFloorPx(el, target.width, target.height);
    const scaleFontSize = (fontSize: number) =>
      Math.max(floor, Math.round(fontSize * contentScale));
    if (el.fontSize) {
      result.fontSize = scaleFontSize(el.fontSize);
    }
    if (el.type === 'text' && el.richText) {
      result.richText = el.richText.map((run) =>
        run.fontSize === undefined
          ? { ...run }
          : {
              ...run,
              fontSize: scaleRichTextRunFontSize(
                run.fontSize,
                contentScale,
                floor
              ),
            }
      );
    }
    if (el.autoFitMinFontSize) {
      result.autoFitMinFontSize = Math.max(
        1,
        Math.round(el.autoFitMinFontSize * contentScale)
      );
    }
    if (el.autoFitPreviousMinFontSize) {
      result.autoFitPreviousMinFontSize = Math.max(
        1,
        Math.round(el.autoFitPreviousMinFontSize * contentScale)
      );
    }
  }

  if (el.type === 'icon') {
    const minimum = Math.max(
      MIN_DIMENSION_PX,
      Math.round(Math.min(target.width, target.height) * 0.03)
    );
    const factor = Math.max(1, minimum / Math.max(1, Math.min(newW, newH)));
    if (factor > 1) {
      newW = Math.max(1, Math.round(newW * factor));
      newH = Math.max(1, Math.round(newH * factor));
      result.width = newW;
      result.height = newH;
    }
  }

  // Cover images and full-bleed shapes keep their fractional position
  // (per-axis scale); an element inside a panel resolves HORIZONTALLY against
  // that panel (its vertical anchor still resolves against the canvas — a
  // panel is full-height, so panel-bottom and canvas-bottom coincide); a
  // grouped element (explicit groupId or a synthetic copy-stack frame) follows
  // its group's anchor transform; everything else snaps to the derived anchor.
  let x: number;
  let y: number;
  const groupFrameFills = groupBox ? containerFills(groupBox) : false;
  const groupFrameScaleX = groupFrameFills ? containerScaleX : typeScale;
  const groupFrameW = groupBox
    ? groupFrameFills
      ? Math.round(groupBox.width * containerScaleX)
      : groupBox.width * typeScale
    : 0;
  const groupFrameH = groupBox ? groupBox.height * typeScale : 0;
  const fullCanvasContain =
    perAxis && el.type === 'image' && (el.fitMode || 'cover') === 'contain';
  if (fullCanvasContain) {
    const centerX =
      el.width >= source.width * 0.95 ||
      Math.abs(el.x + el.width / 2 - source.width / 2) <= 1;
    const centerY =
      el.height >= source.height * 0.95 ||
      Math.abs(el.y + el.height / 2 - source.height / 2) <= 1;
    // A strip or column keeps its authored edge on the non-centered axis. Only
    // an axis that spanned or was centered in the source is centered here.
    x = centerX
      ? Math.round((target.width - newW) / 2)
      : Math.max(0, Math.min(Math.round(el.x * scaleX), target.width - newW));
    y = centerY
      ? Math.round((target.height - newH) / 2)
      : Math.max(0, Math.min(Math.round(el.y * scaleY), target.height - newH));
  } else if (perAxis) {
    x = Math.round(el.x * scaleX) + paintedMaskOffsetX;
    y = Math.round(el.y * scaleY) + paintedMaskOffsetY;
  } else if (groupBox) {
    x = Math.round(
      (container
        ? placeInContainer(groupBox, groupFrameW)
        : anchorX(anchor, target.width, groupFrameW)) +
        (el.x - groupBox.x) * groupFrameScaleX
    );
    y = Math.round(
      anchorY(anchor, target.height, groupFrameH) +
        (el.y - groupBox.y) * typeScale
    );
  } else {
    x = container
      ? placeInContainer(
          { x: el.x, y: el.y, width: el.width, height: el.height },
          newW
        )
      : anchorX(anchor, target.width, newW);
    y = anchorY(anchor, target.height, newH);
  }

  // Pixel-valued STYLE (as opposed to geometry) rides the element's own size
  // change. `smartReflow` used to return geometry only, so a 26px pill radius,
  // a 3px CTA stroke and every text shadow/stroke offset came through the
  // seed-copy deep clone verbatim and stayed authored for the source canvas.
  const styleScale = el.height > 0 ? newH / el.height : scale;
  if (typeof el.borderRadius === 'number' && el.borderRadius !== 0) {
    // Pill invariant: scale-then-round breaks it — round(26 × 0.625) = 16 on a
    // round(52 × 0.625) = 33px chip that needs 17. A radius authored AS a pill
    // is recomputed from the new height; anything else scales proportionally.
    result.borderRadius =
      el.height > 0 && Math.abs(el.borderRadius - el.height / 2) <= 1
        ? Math.max(1, Math.round(newH / 2))
        : scalePx(el.borderRadius, styleScale);
  }
  if (typeof el.strokeWidth === 'number') {
    result.strokeWidth = scalePx(el.strokeWidth, styleScale);
  }
  if (typeof el.letterSpacing === 'number') {
    result.letterSpacing = scalePx(el.letterSpacing, styleScale);
  }
  if (el.textStroke) {
    result.textStroke = {
      ...el.textStroke,
      width: scalePx(el.textStroke.width, styleScale),
    };
  }
  if (el.textShadow) {
    result.textShadow = {
      ...el.textShadow,
      blur: scalePx(el.textShadow.blur, styleScale),
      offsetX: scalePx(el.textShadow.offsetX, styleScale),
      offsetY: scalePx(el.textShadow.offsetY, styleScale),
    };
  }

  const safe = getSafeZoneInset(target.formatId || '', target.width, target.height);
  const safeW = safe.right - safe.left;
  const safeH = safe.bottom - safe.top;
  const fullBleedDecoration =
    (el.type === 'icon' || el.type === 'path' || el.type === 'raster') &&
    (el.width >= source.width * 0.95 || el.height >= source.height * 0.95);
  if ((el.type === 'icon' || el.type === 'path') && !fullBleedDecoration) {
    const factor = Math.min(1, safeW / Math.max(1, newW), safeH / Math.max(1, newH));
    if (factor < 1) {
      newW = Math.max(1, Math.floor(newW * factor));
      newH = Math.max(1, Math.floor(newH * factor));
      result.width = newW;
      result.height = newH;
    }
  }
  const sharedFrameClamp = groupBox && !groupBox.anchor && !perAxis;
  if (sharedFrameClamp) {
    // Every stack member takes the same frame shift, including icons, paths and
    // raster decorations. Per-element safe-zone fallback stays type-gated below.
    const frameLeft = container
      ? placeInContainer(groupBox, groupFrameW)
      : anchorX(anchor, target.width, groupFrameW);
    const frameTop = anchorY(anchor, target.height, groupFrameH);
    if (groupFrameW <= safeW) {
      if (frameLeft < safe.left) x = Math.round(x + safe.left - frameLeft);
      else if (frameLeft + groupFrameW > safe.right) {
        x = Math.round(x - (frameLeft + groupFrameW - safe.right));
      }
    }
    if (groupFrameH <= safeH) {
      if (frameTop < safe.top) y = Math.round(y + safe.top - frameTop);
      else if (frameTop + groupFrameH > safe.bottom) {
        y = Math.round(y - (frameTop + groupFrameH - safe.bottom));
      }
    }
  }

  // Keep text, images, and shapes inside the title-safe area so they remain
  // readable / uncropped by platform overlays. For images and shapes we only
  // nudge when the element actually overlaps a safe-zone edge, preserving the
  // user's intentional edge-to-edge placements when possible. A symbol
  // instance (a CTA lockup) clamps like a shape — its plate+label expand
  // from its box, so nudging the box nudges the whole unit.
  if (
    el.type === 'text' ||
    el.type === 'image' ||
    el.type === 'shape' ||
    el.type === 'symbol' ||
    el.type === 'icon' ||
    el.type === 'path' ||
    el.type === 'raster'
  ) {
    if (el.type === 'text' && newW > safeW) {
      newW = Math.max(10, Math.floor(safeW));
      result.width = newW;
    }
    const clampElementX = () => {
      if (fullBleedDecoration) return;
      if (el.type === 'text') {
        if (x < safe.left) x = safe.left;
        if (x + newW > safe.right) x = Math.max(safe.left, safe.right - newW);
        return;
      }
      const isChip =
        !!el.originId?.endsWith('-bg') ||
        el.width * el.height < source.width * source.height * 0.06;
      const flushLeft = !el.groupId && !isChip && x === 0;
      const flushRight =
        !el.groupId && !isChip && Math.abs(x + newW - target.width) <= 1;
      if (newW <= safeW && !perAxis) {
        if (x < safe.left && !flushLeft) x = safe.left;
        if (x + newW > safe.right && !flushRight) {
          x = Math.max(safe.left, safe.right - newW);
        }
      }
    };
    const clampElementY = () => {
      if (fullBleedDecoration) return;
      if (el.type === 'text') {
        if (y < safe.top) y = safe.top;
        if (y + newH > safe.bottom) y = Math.max(safe.top, safe.bottom - newH);
        return;
      }
      const isChip =
        !!el.originId?.endsWith('-bg') ||
        el.width * el.height < source.width * source.height * 0.06;
      const flushTop = !el.groupId && !isChip && y === 0;
      const flushBottom =
        !el.groupId && !isChip && Math.abs(y + newH - target.height) <= 1;
      if (newH <= safeH && !perAxis) {
        if (y < safe.top && !flushTop) y = safe.top;
        if (y + newH > safe.bottom && !flushBottom) {
          y = Math.max(safe.top, safe.bottom - newH);
        }
      }
    };
    if (sharedFrameClamp) {
      if (groupFrameW > safeW) clampElementX();
      if (groupFrameH > safeH) clampElementY();
    } else {
      clampElementX();
      clampElementY();
    }
  }

  // A path's nodes are element-local, so transforming only the box left the
  // DRAWN pixels at their source-canvas coordinates — a rule authored under a
  // square's copy floated mid-canvas on the story, detached from everything.
  // Scale every contour (and their handles, which are absolute control points)
  // with the box; the box's own x/y carries the translation.
  if (
    el.type === 'path' &&
    (el.nodes?.length || el.subpaths?.length) &&
    el.width > 0 &&
    el.height > 0
  ) {
    const nodeScaleX = newW / el.width;
    const nodeScaleY = newH / el.height;
    if (nodeScaleX !== 1 || nodeScaleY !== 1) {
      result.nodes = el.nodes
        ? scalePathNodes(el.nodes, nodeScaleX, nodeScaleY)
        : undefined;
      result.subpaths = el.subpaths?.map((nodes) =>
        scalePathNodes(nodes, nodeScaleX, nodeScaleY)
      );
    }
  }

  result.x = x;
  result.y = y;
  return result;
};

type SeededLayoutBox = { x: number; y: number; width: number; height: number };

type SeededTextUnit = {
  key: string;
  order: number;
  anchorIndex: number;
  memberIndexes: number[];
  stackBox?: GroupBox;
};

const seededBounds = (
  elements: DesignerElement[],
  indexes: number[]
): SeededLayoutBox => {
  const boxes = indexes.map((index) => elements[index]).filter((el) => el && el.type !== 'group');
  if (!boxes.length) return { x: 0, y: 0, width: 0, height: 0 };
  const left = Math.min(...boxes.map((el) => el.x));
  const top = Math.min(...boxes.map((el) => el.y));
  const right = Math.max(...boxes.map((el) => el.x + el.width));
  const bottom = Math.max(...boxes.map((el) => el.y + el.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
};

const seededBoxesOverlap = (a: SeededLayoutBox, b: SeededLayoutBox) =>
  a.x < b.x + b.width && a.x + a.width > b.x &&
  a.y < b.y + b.height && a.y + a.height > b.y;

/**
 * Repair the copies, never the source document. Text units retain their source
 * order, and every explicit group/companion moves as one. This pass is only
 * called for newly seeded outputs; resize and linked propagation have their own
 * established geometry rules.
 */
export const repairSeededLayout = (
  sourceElements: DesignerElement[],
  copies: DesignerElement[],
  source: TypeBasisCanvas,
  target: TypeBasisCanvas & { formatId?: string }
): DesignerElement[] => {
  if (sourceElements.length !== copies.length) return copies;
  const working = copies.map((el) => ({ ...el }));
  const initial = copies.map((el) => ({ ...el }));
  const safe = getSafeZoneInset(target.formatId || '', target.width, target.height);
  const safeW = Math.max(1, safe.right - safe.left);
  const safeH = Math.max(1, safe.bottom - safe.top);
  const stackBoxes = computeTextStackBoxes(sourceElements, source, true);
  const gap = Math.max(2, Math.round(typeBasisPx(target.width, target.height) * 0.008));

  const translate = (unit: SeededTextUnit, dx: number, dy: number) => {
    for (const index of unit.memberIndexes) {
      const el = working[index];
      if (!el || el.type === 'group') continue;
      working[index] = { ...el, x: Math.round(el.x + dx), y: Math.round(el.y + dy) };
    }
  };

  const scale = (unit: SeededTextUnit, box: SeededLayoutBox, factor: number) => {
    if (!(factor > 0) || factor === 1) return;
    for (const index of unit.memberIndexes) {
      const el = working[index];
      if (!el || el.type === 'group') continue;
      const width = Math.max(1, Math.round(el.width * factor));
      const height = Math.max(1, Math.round(el.height * factor));
      const next: DesignerElement = {
        ...el,
        x: Math.round(box.x + (el.x - box.x) * factor),
        y: Math.round(box.y + (el.y - box.y) * factor),
        width,
        height,
      };
      if (el.type === 'text') {
        const floor = Math.min(
          el.fontSize || 16,
          Math.max(el.autoFitMinFontSize || 1, roleFontFloorPx(el, target.width, target.height))
        );
        if (el.fontSize) next.fontSize = Math.max(floor, Math.floor(el.fontSize * factor));
        next.autoFit = true;
        next.autoFitMinFontSize = floor;
        if (el.richText) {
          next.richText = el.richText.map((run) => run.fontSize === undefined
            ? { ...run }
            : { ...run, fontSize: scaleRichTextRunFontSize(run.fontSize, factor, floor) });
        }
      }
      if (typeof el.strokeWidth === 'number') next.strokeWidth = scalePx(el.strokeWidth, factor);
      if (typeof el.borderRadius === 'number') next.borderRadius = scalePx(el.borderRadius, factor);
      if (typeof el.letterSpacing === 'number') next.letterSpacing = scalePx(el.letterSpacing, factor);
      if (el.type === 'path' && el.width > 0 && el.height > 0) {
        const scaleX = width / el.width;
        const scaleY = height / el.height;
        if (el.nodes) next.nodes = scalePathNodes(el.nodes, scaleX, scaleY);
        if (el.subpaths) {
          next.subpaths = el.subpaths.map((nodes) => scalePathNodes(nodes, scaleX, scaleY));
        }
      }
      working[index] = next;
    }
  };

  // Identical copy in the same column is an authored layer — an offset
  // headline shadow, a duplicated caption. The export preflight treats it as
  // intentional, so the seeded-layout collision pass must not push the layers
  // apart; they keep their offset and scale/move together with their stack.
  const sourceTextOf = (unit: SeededTextUnit) =>
    sourceElements[unit.anchorIndex]?.text?.trim();
  const isLayeredCopy = (a: SeededTextUnit, b: SeededTextUnit) => {
    const text = sourceTextOf(a);
    return !!text && text === sourceTextOf(b);
  };

  const pack = (units: SeededTextUnit[]) => {
    const ordered = [...units].sort((a, b) => a.order - b.order);
    const placed: SeededTextUnit[] = [];
    for (const unit of ordered) {
      for (const other of placed) {
        if (isLayeredCopy(unit, other)) continue;
        let box = seededBounds(working, unit.memberIndexes);
        const otherBox = seededBounds(working, other.memberIndexes);
        if (!seededBoxesOverlap(box, otherBox)) continue;
        translate(unit, 0, otherBox.y + otherBox.height + gap - box.y);
        box = seededBounds(working, unit.memberIndexes);
      }
      placed.push(unit);
    }
  };

  const fitBlock = (units: SeededTextUnit[], left: number, width: number, center = false) => {
    if (!units.length) return;
    pack(units);
    for (let pass = 0; pass < 3; pass++) {
      const box = seededBounds(working, units.flatMap((unit) => unit.memberIndexes));
      const factor = Math.min(1, width / Math.max(1, box.width), safeH / Math.max(1, box.height));
      if (factor < 1) {
        for (const unit of units) scale(unit, box, factor);
        pack(units);
      }
      const fitted = seededBounds(working, units.flatMap((unit) => unit.memberIndexes));
      const dx = left - fitted.x + Math.max(0, (width - fitted.width) / 2);
      const desiredY = center
        ? safe.top + Math.max(0, (safeH - fitted.height) / 2)
        : Math.min(Math.max(fitted.y, safe.top), safe.bottom - Math.min(fitted.height, safeH));
      const dy = desiredY - fitted.y;
      if (dx || dy) for (const unit of units) translate(unit, dx, dy);
      if (factor === 1) break;
    }
  };

  const sourceOrder = sourceElements
    .map((el, index) => ({ el, index }))
    .filter(({ el }) => el.type === 'text' && !!el.text?.trim() && !el.hidden && (el.opacity ?? 1) > 0)
    .sort((a, b) => a.el.y - b.el.y || a.el.x - b.el.x || a.index - b.index);
  const units: SeededTextUnit[] = [];
  const seen = new Set<string>();
  for (const { el, index } of sourceOrder) {
    const key = groupKeyOf(el) ?? `text-${el.id || index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const memberIndexes = sourceElements
      .map((member, memberIndex) => ({ member, memberIndex }))
      .filter(({ member }) =>
        member.type !== 'group' && (groupKeyOf(member) ?? `text-${member.id}`) === key
      )
      .map(({ memberIndex }) => memberIndex);
    units.push({
      key,
      order: units.length,
      anchorIndex: index,
      memberIndexes: memberIndexes.length ? memberIndexes : [index],
      stackBox: stackBoxes.get(el),
    });
  }

  const stacks = new Map<GroupBox | undefined, SeededTextUnit[]>();
  for (const unit of units) {
    const key = unit.stackBox;
    const stack = stacks.get(key) ?? [];
    stack.push(unit);
    stacks.set(key, stack);
  }
  for (const stack of stacks.values()) {
    const before = stack.map((unit) => seededBounds(working, unit.memberIndexes));
    pack(stack);
    const allIndexes = stack.flatMap((unit) => unit.memberIndexes);
    const box = seededBounds(working, allIndexes);
    const changed = stack.some((unit, index) => {
      const next = seededBounds(working, unit.memberIndexes);
      return next.x !== before[index].x || next.y !== before[index].y;
    });
    if (!changed && box.height <= safeH && box.width <= safeW &&
        box.x >= safe.left && box.y >= safe.top &&
        box.x + box.width <= safe.right && box.y + box.height <= safe.bottom) {
      continue;
    }
    if (target.width / target.height > 2 && box.height > safeH && stack.length > 1) {
      let titleIndex = 0;
      let largest = -Infinity;
      stack.forEach((unit, index) => {
        const fontSize = copies[unit.anchorIndex]?.fontSize || 16;
        if (fontSize > largest) {
          largest = fontSize;
          titleIndex = index;
        }
      });
      const titleEnd = Math.min(stack.length - 2, titleIndex);
      const columnGap = Math.max(gap * 2, Math.round(typeBasisPx(target.width, target.height) * 0.03));
      const columnWidth = Math.max(1, (safeW - columnGap) / 2);
      fitBlock(stack.slice(0, titleEnd + 1), safe.left, columnWidth, true);
      fitBlock(stack.slice(titleEnd + 1), safe.left + columnWidth + columnGap, columnWidth, true);
    } else {
      fitBlock(stack, Math.min(Math.max(box.x, safe.left), safe.right - Math.min(box.width, safeW)), Math.min(box.width, safeW));
    }
  }

  // A background plate authored immediately below text in z-order follows the
  // measured movement of every text unit it contains, even without a groupId.
  const attached = new Map<number, SeededTextUnit[]>();
  for (const unit of units) {
    const sourceText = sourceElements[unit.anchorIndex];
    for (let index = unit.anchorIndex - 1; index >= 0; index--) {
      const candidate = sourceElements[index];
      if (candidate.type !== 'shape' || candidate.hidden || candidate.groupId) continue;
      if (candidate.width >= source.width * 0.95 || candidate.height >= source.height * 0.95) continue;
      if (boxOverlapRatio(sourceText, candidate) < CONTAINED_RATIO) continue;
      attached.set(index, [...(attached.get(index) ?? []), unit]);
      break;
    }
  }
  for (const [shapeIndex, textUnits] of attached) {
    if (textUnits.some((unit) => unit.memberIndexes.includes(shapeIndex))) continue;
    const anchors = textUnits.map((unit) => unit.anchorIndex);
    const before = seededBounds(initial, anchors);
    const after = seededBounds(working, anchors);
    if (!before.width || !before.height || !after.width || !after.height) continue;
    const shape = initial[shapeIndex];
    const scaleX = after.width / before.width;
    const scaleY = after.height / before.height;
    working[shapeIndex] = {
      ...working[shapeIndex],
      x: Math.round(after.x - (before.x - shape.x) * scaleX),
      y: Math.round(after.y - (before.y - shape.y) * scaleY),
      width: Math.max(1, Math.round(shape.width * scaleX)),
      height: Math.max(1, Math.round(shape.height * scaleY)),
    };
  }

  return working;
};

export const estimateFocalPoint = (
  naturalWidth: number,
  naturalHeight: number
): { x: number; y: number } => {
  const ratio = naturalWidth / naturalHeight;
  if (ratio < 1) {
    return { x: 0.5, y: 0.35 };
  }
  return { x: 0.5, y: 0.5 };
};

export const getSafeZoneInset = (
  formatId: string,
  width: number,
  height: number
) => {
  const fallback = {
    left: width * 0.05,
    top: height * 0.05,
    right: width * 0.95,
    bottom: height * 0.95,
  };
  const zones = getEnforcedSafeZones(formatId, width, height);
  if (zones.every((zone) => zone.kind === 'title-safe')) {
    return fallback;
  }
  const policy = CHANNEL_PRESETS.find((preset) => preset.id === formatId)?.safeZoneLayout;
  // Existing edge-to-edge presets keep their canvas default. Newly zoned
  // formats opt into retaining generic margins on every unobstructed side.
  let left = policy === 'preserve-generic-margins' ? fallback.left : 0;
  let top = policy === 'preserve-generic-margins' ? fallback.top : 0;
  let right = policy === 'preserve-generic-margins' ? fallback.right : width;
  let bottom = policy === 'preserve-generic-margins' ? fallback.bottom : height;
  // Full-width UI bands inset the top/bottom. A substantial edge rail or
  // profile region also insets its side; small corner badges stay local.
  for (const z of zones) {
    if (z.kind !== 'obstruction') continue;
    const spansWidth = z.x <= 0 && z.x + z.width >= width;
    const coversVerticalEdge = z.height >= height * 0.25;
    if (spansWidth && z.y <= 0) top = Math.max(top, z.y + z.height);
    if (spansWidth && z.y + z.height >= height) {
      bottom = Math.min(bottom, z.y);
    }
    if (coversVerticalEdge && z.x <= 0) left = Math.max(left, z.x + z.width);
    if (coversVerticalEdge && z.x + z.width >= width) right = Math.min(right, z.x);
  }
  // Degenerate zone data (overlays covering the canvas) — fall back rather
  // than clamp everything into a zero-area box.
  if (left >= right || top >= bottom) {
    return fallback;
  }
  return { left, top, right, bottom };
};
