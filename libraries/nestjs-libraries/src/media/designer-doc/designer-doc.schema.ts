/**
 * Sole source of truth for the DesignerDoc contract.
 *
 * Frontend: `import type` only. The runtime schema is backend-only; the client
 * bundle must not depend on zod.
 *
 * This module intentionally resolves the drift between the frontend store copy
 * and the former server-side mirror in design-render.types.ts.
 */

import { z } from 'zod';
import { parseDesignerFilterToken } from '../design-render/filter-tokens';
import { MAX_MOTION_BLUR_SAMPLES } from './motion-blur';
import { isSvgMarkupSrc } from './svg-src';
import { isDesignerSrc } from './renderable-src';
import {
  DESIGNER_DOC_VERSION,
  MAX_CLIPS_PER_TRACK,
  MAX_DIMENSION,
  MAX_ELEMENTS_PER_OUTPUT,
  MAX_FILTERS_PER_ELEMENT,
  MAX_COLOR_LEN,
  MAX_FONT_FAMILY_LEN,
  MAX_FONT_SIZE,
  MAX_RICH_TEXT_RUNS,
  MAX_INLINE_SRC_LEN,
  MAX_LAYER_STYLES,
  MAX_SMART_FILTERS,
  MAX_OPS_PER_REQUEST,
  MAX_MOTION_PATH_POINTS,
  MAX_OUTPUTS,
  MAX_PAGES_PER_OUTPUT,
  MAX_PATH_NODES,
  MAX_SRC_LEN,
  MAX_TEXT_LEN,
  MAX_TRACKS,
  MAX_VIDEO_DURATION_MS,
} from './designer-doc.limits';

const clamp = (v: number, min: number, max: number) =>
  Math.min(Math.max(v, min), max);

const strictNum = (min: number, max: number) =>
  z.number().finite().min(min).max(max);

const lenientNum = (min: number, max: number, fallback: number) =>
  z.number().finite().catch(fallback).transform((v) => clamp(v, min, max));

/**
 * Clip playback rate. `0` is a Freeze Frame hold — the renderers hold the
 * source frame at `trimInMs` for the clip's timeline duration (see
 * `designer-doc/speed-curve`). Every MOVING clip stays in 0.1–10, so a
 * sub-minimum value is still rejected/clamped rather than silently becoming a
 * hold: only an exact `0` opts into the freeze semantics.
 */
const MOVING_CLIP_MIN_SPEED = 0.1;
const CLIP_MAX_SPEED = 10;
const isClipSpeed = (v: number) => v === 0 || (v >= MOVING_CLIP_MIN_SPEED && v <= CLIP_MAX_SPEED);

export const StrictClipSpeedSchema = z
  .number()
  .finite()
  .min(0)
  .max(CLIP_MAX_SPEED)
  .refine(isClipSpeed, {
    message: 'speed must be 0 (held frame) or between 0.1 and 10',
  });

const lenientClipSpeed = () =>
  z
    .number()
    .finite()
    .optional()
    .catch(undefined)
    .transform((v) =>
      v === undefined ? undefined : v === 0 ? 0 : clamp(v, MOVING_CLIP_MIN_SPEED, CLIP_MAX_SPEED)
    );

// Fields that are optional in strict stay optional in lenient: parse
// validates and clamps what is present but stamps NOTHING onto elements that
// never had it. The old `lenientNum(..., 16)` applied unconditionally, so
// every image, shape and group container carried `fontSize: 16` (and every
// AI-composed document paid for it — it made half the golden snapshot one
// repeated constant). Renderers fall back (`el.fontSize || 16`) where a
// value actually matters.
const lenientOptionalNum = (min: number, max: number) =>
  z
    .number()
    .finite()
    .optional()
    .catch(undefined)
    .transform((v) => (v === undefined ? undefined : clamp(v, min, max)));

const dualObject = <S extends z.ZodRawShape, L extends z.ZodRawShape>(
  strictShape: S,
  lenientShape: L
) => ({
  strict: z.object(strictShape).strict(),
  lenient: z.object(lenientShape).passthrough(),
});

export const MAX_OPS_PER_REQUEST_SCHEMA = z
  .array(z.any())
  .max(MAX_OPS_PER_REQUEST);

export const ColorSchema = z.string().max(MAX_COLOR_LEN);

export const SrcSchema = z
  .string()
  // Shared with the fileId resolver (composition-file-sources.ts) so a stored
  // File.path that is not loadable can never be injected as a doc `src`.
  .refine(
    isDesignerSrc,
    'src must be a data: or http(s) URL, a same-origin /uploads/ path, or raw SVG markup (icon elements only)'
  )
  .refine(
    // Remote URLs and relative upload paths stay tight; inline payloads (data:
    // URLs, raw SVG markup on icon elements) get the larger budget from
    // MAX_INLINE_SRC_LEN.
    (s) =>
      s.length <= (/^https?:\/\//.test(s) || /^\/uploads\//.test(s) ? MAX_SRC_LEN : MAX_INLINE_SRC_LEN),
    'src is too long'
  );

export const QrCodeSettingsSchema = z.object({
  value: z.string().min(1).max(2048),
  foreground: z.string().regex(/^#[0-9a-f]{6}$/i),
  background: z.string().regex(/^#[0-9a-f]{6}$/i),
  errorCorrection: z.enum(['L', 'M', 'Q', 'H']),
  margin: z.number().int().min(0).max(8),
}).strict();

export const DesignerFilterStringSchema = z
  .string()
  .max(32)
  .refine(
    (s) => parseDesignerFilterToken(s) !== null,
    'invalid filter token'
  );

const FiltersSchema = z
  .array(DesignerFilterStringSchema)
  .max(MAX_FILTERS_PER_ELEMENT)
  .optional();


/** Symbol definitions live on the doc, referenced by every instance. */
const symbolDefinitionShape = (element: z.ZodTypeAny) =>
  z.object({
    id: z.string().max(200),
    name: z.string().max(200),
    width: z.number().finite().min(1).max(MAX_DIMENSION),
    height: z.number().finite().min(1).max(MAX_DIMENSION),
    children: z.array(element).max(MAX_ELEMENTS_PER_OUTPUT),
  });

const SymbolOverridesSchema = z
  .record(
    z.string().max(200),
    z.object({
      text: z.string().max(MAX_TEXT_LEN).optional(),
      src: SrcSchema.optional(),
      fileId: z.string().max(200).optional(),
      fill: ColorSchema.optional(),
      naturalWidth: z.number().finite().min(0).max(MAX_DIMENSION).optional(),
      naturalHeight: z.number().finite().min(0).max(MAX_DIMENSION).optional(),
      fitMode: z.enum(['contain', 'cover', 'fill']).optional(),
    })
  )
  .optional();

const SlotSchema = z
  .object({
    name: z.string().max(120),
    kind: z.enum(['text', 'image', 'color']),
    order: z.number().finite().min(0).max(10000).optional(),
  })
  .optional();

const CaptionStyleSchema = z
  .object({
    preset: z
      .enum(['plain', 'karaoke', 'word-pop', 'bold-highlight', 'box-highlight'])
      .optional(),
    activeColor: ColorSchema.optional(),
    inactiveColor: ColorSchema.optional(),
    spokenColor: ColorSchema.optional(),
    highlightColor: ColorSchema.optional(),
  })
  .optional();

const BeatsSchema = z
  .array(z.number().finite().min(0).max(MAX_VIDEO_DURATION_MS))
  .max(4000)
  .optional();

/** One definition for the element and clip stroke options alike. */
const StrokeStyleSchema = z
  .object({
    dash: z.array(z.number().finite().min(0).max(1000)).max(8).optional(),
    dashOffset: z.number().finite().optional(),
    lineCap: z.enum(['butt', 'round', 'square']).optional(),
    lineJoin: z.enum(['miter', 'round', 'bevel']).optional(),
    miterLimit: z.number().finite().min(1).max(100).optional(),
    arrowStart: z.enum(['none', 'arrow', 'triangle', 'circle', 'square', 'bar']).optional(),
    arrowEnd: z.enum(['none', 'arrow', 'triangle', 'circle', 'square', 'bar']).optional(),
  })
  .optional();

/**
 * One definition for both parsers: a warp is a small closed set of names plus
 * three bounded scalars, with nothing lenient about it worth a second shape.
 */
const WarpSchema = z
  .object({
    preset: z.enum([
      'arc',
      'arc-lower',
      'arc-upper',
      'arch',
      'bulge',
      'shell-lower',
      'shell-upper',
      'flag',
      'wave',
      'rise',
      'fish',
    ]),
    bend: z.number().finite().min(-100).max(100).optional(),
    distortH: z.number().finite().min(-100).max(100).optional(),
    distortV: z.number().finite().min(-100).max(100).optional(),
  })
  .optional();

/** One definition, shared by layers and clips — they carry the same stack. */
const SmartFilterStackSchema = z
  .array(
    z.object({
      id: z.string().max(60),
      params: z
        .record(
          z.string().max(40),
          z.union([z.number(), z.string().max(200), z.boolean()])
        )
        .optional(),
      enabled: z.boolean().optional(),
    })
  )
  .max(MAX_SMART_FILTERS)
  .optional();

// ---------------------------------------------------------------------------
// Explicit TypeScript contract
// ---------------------------------------------------------------------------
// The project's tsconfig has `strictNullChecks: false`. Under that setting
// zod's `z.infer` marks every object field as optional, which would break the
// frontend store and renderer that depend on required fields (e.g.
// `output.width`). The runtime schema remains the sole validation authority;
// the explicit interfaces below are the compile-time source of truth.
// ---------------------------------------------------------------------------

export interface TextRun {
  text: string;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number;
  fontStyle?: 'normal' | 'italic';
  fill?: string;
  underline?: boolean;
  lineThrough?: boolean;
}

export interface DesignerTextShadow {
  color: string;
  blur: number;
  offsetX: number;
  offsetY: number;
}

export interface DesignerTextStroke {
  color: string;
  width: number;
}

// The path node shape lives with the tracing code it belongs to; re-exported
// here so `DesignerElement` consumers get it from the one contract module (see
// designer-doc.drift.spec.ts).
export type { DesignerPathNode } from './path-geometry';
export type { KeyframeEase, EaseHandles, EasePreset } from './keyframes';
export type { SpeedCurvePoint } from './speed-curve';
export type { TextReveal, TextRevealMode } from './text-reveal';
export type { MotionBlur } from './motion-blur';
export type { StrokeStyle, ArrowHead, LineCap, LineJoin } from './stroke-style';
export type { VideoTextExtrusion } from './text-extrusion';
export type { CaptionStyle, CaptionPreset } from './caption-styles';
export type { SymbolDefinition, SymbolOverrides, SlotDefinition } from './symbols';
import type { SymbolDefinition, SymbolOverrides, SlotDefinition } from './symbols';
import type { CaptionStyle } from './caption-styles';
import type { StrokeStyle } from './stroke-style';
import type { MotionBlur } from './motion-blur';
import type { Keyframe, KeyframeEase } from './keyframes';
import type { TextReveal } from './text-reveal';
import type { DesignerPathNode } from './path-geometry';
import type { SpeedCurvePoint } from './speed-curve';
import type { VideoTextExtrusion } from './text-extrusion';

export interface DesignerCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesignerMask {
  type: 'shape' | 'text';
  shape?: 'ellipse' | 'rounded-rect' | 'triangle' | 'star' | 'hexagon' | 'heart';
  cornerRadius?: number;
  text?: string;
  fontFamily?: string;
  fontWeight?: number;
}

export interface DesignerGradientStop {
  offset: number;
  color: string;
}

export interface DesignerGradient {
  type: 'linear' | 'radial';
  angle?: number;
  stops: DesignerGradientStop[];
  /**
   * Radial only: where the inner circle sits, as a fraction of the box (0.5,
   * 0.5 is centred — the previous fixed behaviour). An off-centre highlight is
   * what makes a radial read as a light source rather than a bullseye.
   */
  focalX?: number;
  focalY?: number;
}

/**
 * A non-destructive shape/path deformation. The preset names follow
 * Photoshop's Warp menu; the maths lives in `designer-doc/warp`.
 */
export interface DesignerWarp {
  preset:
    | 'arc'
    | 'arc-lower'
    | 'arc-upper'
    | 'arch'
    | 'bulge'
    | 'shell-lower'
    | 'shell-upper'
    | 'flag'
    | 'wave'
    | 'rise'
    | 'fish';
  /** −100…100. Zero is the identity, and both renderers skip it entirely. */
  bend?: number;
  distortH?: number;
  distortV?: number;
}

/**
 * A procedural texture OVERLAY on a background — the base (color, gradient or
 * image) still paints; the texture is a deterministic, seeded pattern
 * composited over it, so the same doc renders identically on the Konva canvas,
 * the node-canvas server renderer and the video frame page.
 */
export interface DesignerTexture {
  type: 'grain' | 'paper';
  /** Overlay strength 0–1; renderers default to 0.35. */
  intensity?: number;
  /** Tile scale multiplier — grain coarseness / paper mottle size. Default 1. */
  scale?: number;
  /** Seed for the deterministic generator. Default 0. */
  seed?: number;
}

export interface DesignerBackground {
  type: 'color' | 'gradient' | 'image';
  color?: string;
  gradient?: DesignerGradient;
  src?: string;
  fileId?: string;
  /** Procedural overlay composited over the base fill (v7). */
  texture?: DesignerTexture;
  /** Cover-crop anchor (0–1) for image backgrounds; defaults to center. */
  focalPoint?: { x: number; y: number };
  /**
   * Subject centroid in SOURCE-image space (0–1) behind `focalPoint`, plus the
   * intrinsic size needed to convert it. Same contract as the image ELEMENT
   * fields: `focalPoint` is only valid for the box aspect it was computed
   * against, so a seeded output re-derives it from these.
   */
  subjectPoint?: { x: number; y: number };
  naturalWidth?: number;
  naturalHeight?: number;
}

/**
 * Photoshop's blend modes. The first 16 map straight to canvas
 * `globalCompositeOperation`; the rest are evaluated by `pixel-ops` on both the
 * client and the server so they render identically.
 */
export type DesignerBlendMode =
  | 'normal' | 'multiply' | 'screen' | 'overlay' | 'darken' | 'lighten'
  | 'color-dodge' | 'color-burn' | 'hard-light' | 'soft-light'
  | 'difference' | 'exclusion' | 'hue' | 'saturation' | 'color' | 'luminosity'
  | 'dissolve' | 'linear-burn' | 'linear-dodge' | 'vivid-light' | 'linear-light'
  | 'pin-light' | 'hard-mix' | 'subtract' | 'divide'
  | 'darker-color' | 'lighter-color';

/** One layer style (effect). `enabled: false` keeps settings while hiding it. */
export interface DesignerLayerStyle {
  type:
    | 'drop-shadow' | 'inner-shadow' | 'outer-glow' | 'inner-glow'
    | 'stroke' | 'bevel-emboss' | 'satin' | 'extrusion'
    | 'color-overlay' | 'gradient-overlay' | 'pattern-overlay'
    | 'noise';
  enabled?: boolean;
  color?: string;
  opacity?: number;
  blendMode?: DesignerBlendMode;
  /** Shadow/glow geometry. Angle is degrees; `useGlobalLight` follows the doc. */
  angle?: number;
  useGlobalLight?: boolean;
  distance?: number;
  spread?: number;
  size?: number;
  /** Grain size for the `noise` style — the pattern tile's scale. */
  scale?: number;
  /** Stroke placement. */
  position?: 'outside' | 'inside' | 'center';
  /** Bevel shape and depth. */
  style?: 'outer-bevel' | 'inner-bevel' | 'emboss' | 'pillow-emboss';
  depth?: number;
  soften?: number;
  highlightColor?: string;
  shadowColor?: string;
  gradient?: DesignerGradient;
  pattern?: DesignerPattern;
}

/** A pattern source — a built-in procedural one, or an uploaded image. */
export interface DesignerPattern {
  /** Built-in generators; omitted when `src`/`fileId` supply an image. */
  preset?: 'stripes' | 'dots' | 'grid' | 'checker' | 'noise';
  src?: string;
  fileId?: string;
  scale?: number;
  angle?: number;
  offsetX?: number;
  offsetY?: number;
  color?: string;
  background?: string;
}

/** What a `fill` layer paints across its box. */
export interface DesignerFillStyle {
  type: 'solid' | 'gradient' | 'pattern';
  color?: string;
  gradient?: DesignerGradient;
  pattern?: DesignerPattern;
}

/**
 * An `adjustment` layer's operation. It transforms the pixels of everything
 * beneath it (within its group, or just the layer below when `clipped`).
 */
export interface DesignerAdjustment {
  type:
    | 'brightness-contrast' | 'levels' | 'curves' | 'exposure'
    | 'hue-saturation' | 'color-balance' | 'black-white' | 'photo-filter'
    | 'channel-mixer' | 'selective-color' | 'invert' | 'posterize'
    | 'threshold' | 'gradient-map' | 'vibrance' | 'clarity-dehaze';
  /** Op-specific scalars, e.g. `{ brightness: 10, contrast: -5 }`. */
  values?: Record<string, number>;
  /** Photo Filter's tint. */
  color?: string;
  /** Gradient Map's ramp. */
  gradient?: DesignerGradient;
  /** Curves control points per channel, 0–255 in and out. */
  curves?: Record<string, { x: number; y: number }[]>;
}

/** One entry in a layer's non-destructive filter stack. */
export interface DesignerSmartFilter {
  /** A `FILTER_DESCRIPTORS` id. */
  id: string;
  params?: Record<string, number | string | boolean>;
  /** Default true; false keeps the entry but skips it when re-baking. */
  enabled?: boolean;
}

export interface QrCodeSettings {
  value: string;
  foreground: string;
  background: string;
  errorCorrection: 'L' | 'M' | 'Q' | 'H';
  margin: number;
}

export interface DesignerElement {
  id: string;
  type:
    | 'text' | 'image' | 'shape' | 'icon' | 'path' | 'raster'
    // Added in doc v4 for Photoshop-parity layers.
    | 'group' | 'fill' | 'adjustment'
    // Added in doc v6: an instance of a reusable `symbol` definition.
    | 'symbol';
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  opacity: number;
  locked: boolean;
  hidden: boolean;
  name?: string;
  /**
   * The cross-format **reflow move-unit**: elements sharing a `groupId` travel
   * together when a design is re-fitted to a different canvas.
   *
   * NOT deprecated, and NOT superseded by `parentId` — an earlier version of
   * this comment claimed both, and that a v4 migration converted it. No such
   * migration exists (`designer-doc.migrate.ts` never touches the field), and
   * `groupLayers` deliberately writes BOTH: a Photoshop folder should also
   * travel as one unit. They answer different questions. `parentId` is "which
   * folder is this in"; `groupId` is "what must never be separated" — a CTA's
   * plate and its label are one move-unit whether or not anyone grouped them.
   */
  groupId?: string;
  /** The `group` element this layer belongs to. Undefined = top level. */
  parentId?: string;
  /** How this layer composites onto what is beneath it. Default `normal`. */
  blendMode?: DesignerBlendMode;
  /** Clipped to the layer directly below, Photoshop-style. */
  clipped?: boolean;
  /** Non-destructive effects, rendered in list order. */
  styles?: DesignerLayerStyle[];
  /** Group-only: collapsed in the layers panel (editor state, harmless to store). */
  collapsed?: boolean;
  /** `fill` layers only. */
  fillStyle?: DesignerFillStyle;
  /** `adjustment` layers only. */
  adjustment?: DesignerAdjustment;
  /** `symbol` instances: which definition on the doc this is an instance of. */
  symbolId?: string;
  /**
   * Per-instance content overrides, keyed by the id of the element INSIDE the
   * symbol. Content only — structure is shared, which is the rule that keeps
   * symbols comprehensible.
   */
  symbolOverrides?: SymbolOverrides;
  /** Marks this element as a template placeholder. */
  slot?: SlotDefinition;
  flipX?: boolean;
  flipY?: boolean;

  // text
  text?: string;
  richText?: TextRun[];
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number;
  fontStyle?: 'normal' | 'italic';
  fill?: string;
  align?: 'left' | 'center' | 'right' | 'justify';
  /** Vertical alignment of the wrapped text block inside the element box. */
  verticalAlign?: 'top' | 'middle' | 'bottom';
  /** Optional-additive doc v18: editable text source rendered one grapheme per line. */
  textOrientation?: 'horizontal' | 'vertical';
  lineHeight?: number;
  letterSpacing?: number;
  /**
   * Horizontal scale, Photoshop's "Horizontal Scale" — 1 is unscaled, 0.6
   * condenses to 60% of the natural width. Layout happens in unscaled glyph
   * space and is divided by this at paint time, so tracking condenses with the
   * glyphs. Flat text only: rich, curved and on-path text already opt out of
   * the shared fitter for the same reason.
   */
  textScaleX?: number;
  textShadow?: DesignerTextShadow;
  textStroke?: DesignerTextStroke;
  curve?: number;
  textPath?: string;
  /**
   * Case transform, applied before measurement (see `fit-text`) so the wrap
   * matches what is painted.
   */
  textTransform?: 'none' | 'uppercase' | 'lowercase' | 'capitalize';
  /** Extra leading before each paragraph after the first, in px. */
  paragraphSpacing?: number;
  /** First-line indent of each paragraph, in px. */
  firstLineIndent?: number;
  /** Opt-in width-and-height fitting. Undefined retains legacy height fitting. */
  autoFit?: boolean;
  /** Absolute lower bound for auto-fit, in output px. Never grows smaller runs. */
  autoFitMinFontSize?: number;
  /** Pre-enable state used to restore Auto-fit; null means it was absent. */
  autoFitPrevious?: boolean | null;
  /** Pre-enable minimum restored with `autoFitPrevious`. */
  autoFitPreviousMinFontSize?: number;

  // image
  src?: string;
  fileId?: string;
  qr?: QrCodeSettings;
  /**
   * Source viewBox for an `icon` element whose SVG is not drawn on Iconify's
   * 24×24 grid. Both renderers default to 24×24 when absent.
   */
  viewBox?: string;
  crop?: DesignerCrop;
  filters?: string[];
  /**
   * Corner rounding: one number for all four, or `[tl, tr, br, bl]`.
   *
   * Konva's `Rect` has always accepted the tuple and the server's rounded-rect
   * tracer took a scalar, so only uniform rounding was expressible — a card
   * rounded at the top and square at the bottom needed a custom path.
   */
  borderRadius?: number | [number, number, number, number];
  fitMode?: 'contain' | 'cover' | 'fill';
  focalPoint?: { x: number; y: number };
  /**
   * Subject centroid in SOURCE-image space (0..1) behind `focalPoint`. Unlike
   * `focalPoint` — which is the crop window's position and therefore only
   * valid for the box aspect it was computed against — this survives a reflow,
   * so `smartReflow` can re-derive the focal point for the new box.
   */
  subjectPoint?: { x: number; y: number };
  mask?: DesignerMask;
  /**
   * A painted greyscale LAYER MASK — black hides, white reveals, grey is
   * partial. Distinct from `mask` above, which is a preset shape/text
   * silhouette; a layer can carry both.
   *
   * Stored as an uploaded bitmap so all three renderers can composite it with
   * `destination-in`, exactly as they already do for the text/shape stencil.
   */
  maskSrc?: string;
  maskFileId?: string;
  /** Shift-click the mask thumbnail to disable it without discarding it. */
  maskEnabled?: boolean;
  /**
   * A non-destructive filter stack, applied in list order.
   *
   * The recipe is stored; the pixels are not. Whenever the stack changes the
   * client re-runs it from `originalSrc` and uploads the result to `src`, so
   * all three renderers keep drawing a plain bitmap and need no filter code of
   * their own — the reason 47 filters can be editable-forever for the price of
   * one implementation.
   */
  smartFilters?: DesignerSmartFilter[];
  /**
   * The pre-filter pixels the stack is evaluated from. Written once, when the
   * first smart filter is added, and never overwritten — re-baking from the
   * already-baked bitmap would compound the effect on every edit.
   */
  originalSrc?: string;
  originalFileId?: string;
  alt?: string;
  naturalWidth?: number;
  naturalHeight?: number;

  // shape
  /**
   * Pen-tool path, in element-local coordinates. Paths stay vectors because
   * both renderers trace them identically (see `path-geometry`); painted
   * pixels, which cannot be, become a `raster` element instead.
   */
  nodes?: DesignerPathNode[];
  /** Optional additional contours; even-odd filling preserves holes. */
  subpaths?: DesignerPathNode[][];
  fillRule?: 'nonzero' | 'evenodd';
  /** Whether the path's last node joins back to its first. */
  closed?: boolean;

  shape?: 'rect' | 'ellipse' | 'line' | 'star' | 'triangle' | 'polygon';
  /** Side count for `polygon`, point count for `star`. Defaults: 6 and 5. */
  sides?: number;
  /** Star inner-radius as a fraction of the outer radius (0–1). Default 0.5. */
  innerRatio?: number;
  fillGradient?: DesignerGradient;
  stroke?: string;
  strokeWidth?: number;
  /** Dash, cap, join and arrowheads — see `designer-doc/stroke-style`. */
  strokeStyle?: StrokeStyle;
  /**
   * Non-destructive deformation of a shape or path — see `designer-doc/warp`.
   * The geometry above is untouched; both renderers deform on the way out, the
   * same contract text `curve` follows.
   */
  warp?: DesignerWarp;

  // reflow / linked-by-default
  originId?: string;
  /** Product and generated-background ownership; never read by renderers. */
  productSceneId?: string;
  /** Generated background's product element id, remapped with format copies. */
  productSceneProductId?: string;
  anchor?:
    | 'top-left'
    | 'top-center'
    | 'top-right'
    | 'center-left'
    | 'center'
    | 'center-right'
    | 'bottom-left'
    | 'bottom-center'
    | 'bottom-right';

  // drift-resolved: boxShadow present in frontend, absent server copy
  boxShadow?: DesignerTextShadow;
  /**
   * Blur/desaturate what is BEHIND this layer, inside its own shape — the
   * frosted-glass panel that is most of modern social design.
   *
   * Reads the pixels already painted beneath, which both renderers now have:
   * the server composites page-wise, and on the canvas a `sceneFunc` runs with
   * the layer canvas already holding everything below it.
   */
  backdropFilter?: { blur?: number; saturate?: number };
}

export interface StickerFrame {
  url: string;
  durationMs: number;
}

export interface CaptionWord {
  word: string;
  startMs: number;
  endMs: number;
}

/**
 * Transition between two adjacent clips on a track. `fade` is a
 * fade-through-black; `dissolve` is the plain cross-fade; `wipe` slides the
 * incoming clip in over a static outgoing one (`direction`, like `slide`);
 * `zoom` scales both clips through the overlap; `blur` ramps a gaussian blur
 * inversely to the opacity. wipe/zoom/blur are optional-additive on v7 — older
 * docs simply never carry them. Both renderers evaluate them through
 * `designer-doc/transitions` (injected into the frame page as source).
 */
export interface ClipTransition {
  type: 'cut' | 'fade' | 'dissolve' | 'slide' | 'wipe' | 'zoom' | 'blur';
  durationMs: number;
  direction?: 'left' | 'right' | 'up' | 'down';
}

export interface MotionPathPoint {
  x: number;
  y: number;
  /** Clip-relative time; recording preserves the user's relative speed. */
  tMs: number;
}

export interface MotionPath {
  points: MotionPathPoint[];
  ease?: 'linear' | 'easeInOut' | 'easeIn' | 'easeOut';
  /** Optional-additive doc v15; absent keeps the authored/base rotation. */
  followRotation?: boolean;
  /** Internal split origin metadata; ordinary recordings omit these fields. */
  timeOffsetMs?: number;
  timeDurationMs?: number;
  startDx?: number;
  startDy?: number;
  startRotation?: number;
  startAngle?: number;
}

export interface VideoClip {
  id: string;
  /** Optional-additive doc v15: canvas-space, clip-local motion geometry. */
  motionPath?: MotionPath;
  /** Optional-additive doc v10: format-local selection and reflow move-unit. */
  groupId?: string;
  /**
   * Cross-output link key for video variants (see `designer-doc/video-reflow`
   * seeding): sibling clips on other video outputs share it. Geometry and
   * timing never propagate — content/style do.
   */
  originId?: string;
  startMs: number;
  endMs: number;
  trimInMs?: number;
  trimOutMs?: number;
  src?: string;
  fileId?: string;
  /**
   * The media job that produced this clip (optional-additive). Server-side
   * generation is shared by every session on a design, so a remount re-attach
   * and the originating session's live poll can both see the same completed
   * job. Storing the id on the landed clip makes insertion idempotent per job,
   * including across collaboration peers: a second insert for a known job id
   * is skipped, and concurrent peers converge on one clip.
   */
  jobId?: string;
  qr?: QrCodeSettings;
  /**
   * Explicit media-type hint for the clip's `src` (optional-additive). AI-
   * generated videos are stored at extensionless URLs (`/uploads/<org>/…/<hash>`),
   * where the extension sniff in `video-src.ts` mis-reads them as images and the
   * canvas draws a static picture that never plays. Writers that KNOW the type
   * (a timeline drop of a video pick, a generated video landing) set it; readers
   * prefer it over the sniff and fall back to the sniff when it is absent.
   */
  mediaType?: 'video' | 'image';
  /** Optional-additive doc v11: painted alpha mask for a still-image clip. */
  maskSrc?: string;
  maskFileId?: string;
  maskEnabled?: boolean;
  /**
   * A non-destructive filter stack, exactly as on a layer (see `smartFilters`
   * on `DesignerElement`). Only meaningful for clips whose pixels do not change
   * over their own duration — image, shape, text and sticker clips — because a
   * bake is one bitmap. A moving video keeps the native `filters` tokens, which
   * both renderers apply per frame.
   */
  smartFilters?: DesignerSmartFilter[];
  originalSrc?: string;
  originalFileId?: string;
  /**
   * Shutter-based motion blur, derived from this clip's own keyframes. Applied
   * by the frame renderer at export — the live preview draws one sample, the
   * same trade every editor makes.
   */
  motionBlur?: MotionBlur;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
  opacity?: number;
  text?: string;
  /** Optional-additive doc v18: horizontal source or grapheme-wise vertical layout. */
  textOrientation?: 'horizontal' | 'vertical';
  fontFamily?: string;
  fontSize?: number;
  // drift-resolved: fontWeight present in frontend, absent server copy
  fontWeight?: number;
  /** Optional-additive doc v10: upright or italic text. */
  fontStyle?: 'normal' | 'italic';
  /** Optional-additive doc v12: non-destructive 3D text extrusion. */
  textExtrusion?: VideoTextExtrusion;
  /** Optional-additive doc v14: solid text outline, shared with image text. */
  textStroke?: DesignerTextStroke;
  fill?: string;
  /** Optional-additive doc v9: solid/gradient shape/text fills and text alignment. */
  fillGradient?: DesignerGradient;
  align?: 'left' | 'center' | 'right' | 'justify';
  volume?: number;
  fadeInMs?: number;
  fadeOutMs?: number;
  keyframes?: {
    tMs: number;
    props: Record<string, number>;
    /**
     * A preset name, or bezier handles for the graph editor. A segment uses the
     * OUTgoing handle of the keyframe it leaves and the INcoming handle of the
     * one it arrives at; see `designer-doc/keyframes`.
     */
    ease?: KeyframeEase;
    animationPreset?: Keyframe['animationPreset'];
  }[];
  /**
   * Progressive text reveal for text clips (optional-additive): the drawn
   * string is sliced to a growing prefix (chars or words) as the playhead
   * crosses the clip — see `designer-doc/text-reveal`, the single
   * implementation both renderers evaluate. Kept OUT of the keyframe lanes:
   * keyframes animate numeric props only, so a text-content channel would be a
   * second animation system the two renderers could drift on.
   */
  textReveal?: TextReveal;
  naturalWidth?: number;
  naturalHeight?: number;
  transitionIn?: ClipTransition;
  transitionOut?: ClipTransition;
  /**
   * Playback rate: 0.1–10 for moving clips, or exactly 0 for a Freeze Frame
   * hold (the renderers hold the frame at `trimInMs` for the clip duration).
   */
  speed?: number;
  /**
   * CapCut-style speed ramp (optional-additive on v7): piecewise-linear speed
   * points, `atMs` relative to the clip's TIMELINE start. When present with ≥2
   * points it REPLACES the constant `speed` in the source-time mapping — the
   * source time is the integral of the curve (see `designer-doc/speed-curve`,
   * the single implementation both renderers evaluate). Audio export
   * approximates a ramp with the clip's average speed.
   */
  speedCurve?: SpeedCurvePoint[];
  reverse?: boolean;
  freezeAtMs?: number;
  filters?: string[];
  /**
   * Native canvas blend mode for the clip's own draw (optional-additive on
   * v7). Restricted to the modes `globalCompositeOperation` supports — see
   * `CLIP_BLEND_MODES` — so the Konva preview and the frame renderer composite
   * it identically. Transitions still compose through opacity/offset; the
   * blend applies within the clip's layer draw and does not change them.
   */
  blendMode?: ClipBlendMode;
  frames?: StickerFrame[];
  words?: CaptionWord[];
  /**
   * Elapsed caption time before this clip starts (optional-additive). A split
   * continuation keeps the original `words` and advances this offset, so the
   * drawn line never reflows at the cut; both renderers add it when sampling
   * caption state. Clip-local — never copied to a linked variant.
   */
  wordsOffsetMs?: number;
  /**
   * Caption look — karaoke, word-pop and the rest. Resolved into per-word draw
   * state by `designer-doc/caption-styles`, which both renderers call.
   */
  captionStyle?: CaptionStyle;
  /**
   * Beats detected in this AUDIO clip, in ms from its own start. Stored so the
   * analysis runs once rather than on every drag, and so a saved project keeps
   * its grid.
   */
  beats?: number[];
  /**
   * TTS provenance for a voiceover clip: the script and voice it was generated
   * with, plus the tone instructions and provider pin when the user set them.
   * Carried so the inspector can re-voice or re-script the clip in place
   * (optional-additive — mic recordings and pre-existing clips have none).
   */
  voiceover?: { script: string; voice: string; instructions?: string; provider?: string };
  /**
   * Shape clips (doc v5). A shape track's clips carry the same geometry the
   * shape ELEMENTS use, so both renderers trace them through the shared
   * `shape-geometry` helper rather than reimplementing the maths.
   */
  shape?: 'rect' | 'ellipse' | 'line' | 'star' | 'triangle' | 'polygon';
  sides?: number;
  innerRatio?: number;
  stroke?: string;
  strokeWidth?: number;
  /**
   * Corner rounding: one number for all four, or `[tl, tr, br, bl]`.
   *
   * Konva's `Rect` has always accepted the tuple and the server's rounded-rect
   * tracer took a scalar, so only uniform rounding was expressible — a card
   * rounded at the top and square at the bottom needed a custom path.
   */
  borderRadius?: number | [number, number, number, number];
  /**
   * Explicit source-pixel crop (doc v5), same meaning as an element's — it wins
   * over `fitMode`'s automatic cover crop. Lets the Crop tool work on a clip.
   */
  crop?: DesignerCrop;
  fitMode?: 'contain' | 'cover' | 'fill';
  focalPoint?: { x: number; y: number };
}

export interface VideoTrack {
  id: string;
  type: 'video' | 'image' | 'text' | 'audio' | 'sticker' | 'caption' | 'shape' | 'raster';
  clips: VideoClip[];
  /**
   * User-given label (Rename track). Absent means the timeline shows the
   * track's type label — optional and additive, so pre-v7 docs need no
   * migration.
   */
  name?: string;
  gain?: number;
  autoDuck?: boolean;
  /**
   * Muted tracks contribute nothing to the audio mix — the preview engine
   * skips their clips and the server mixer drops them. Visual tracks ignore
   * it (there is nothing to mute); only audio tracks expose the toggle.
   */
  muted?: boolean;
  /**
   * Locked tracks refuse clip edits — drag, trim, split and delete skip their
   * clips (optional-additive; absent = unlocked).
   */
  locked?: boolean;
  /**
   * Hidden tracks are excluded from every renderer: the canvas preview, the
   * frame-renderer script and (for audio tracks) the ffmpeg mix — the same
   * exclusion `muted` applies to the audio paths (optional-additive).
   */
  hidden?: boolean;
}

/**
 * A named point on a VideoOutput's timeline (optional-additive on v7). Editor
 * state that belongs to the document — markers render on the ruler and the
 * playhead snaps to them, but NO renderer reads them.
 */
export interface VideoMarker {
  id: string;
  tMs: number;
  name?: string;
}

export interface VideoOutput {
  id: string;
  /** Optional-additive on v13; freezes document edits, not switching/export. */
  frozen?: boolean;
  formatId: string;
  name: string;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  tracks: VideoTrack[];
  markers?: VideoMarker[];
  /**
   * Canvas background (optional-additive on v7). The frame renderer paints it
   * under the tracks (color/gradient/image/texture); absent = the renderer's
   * black base. Stamped by the AI image→video conversion so a color/gradient
   * page background survives the mode flip.
   */
  bg?: DesignerBackground;
}

export interface DesignerPageContent {
  id: string;
  name?: string;
  /**
   * Per-page background override. Absent = inherit the output's `bg` /
   * `background`. Pages deliberately carry NO size — they inherit their
   * output's canvas.
   */
  background?: DesignerBackground;
  children: DesignerElement[];
}

export interface DesignerOutput {
  id: string;
  /** Optional-additive on v13; freezes document edits, not switching/export. */
  frozen?: boolean;
  /** Optional-additive on v14; outputs in the same group receive linked insertions. */
  contentLinkGroup?: string;
  formatId: string;
  name: string;
  width: number;
  height: number;
  background: string;
  bg?: DesignerBackground;
  children: DesignerElement[];
  /**
   * Additional ordered pages (v8, image mode only). `children` above IS page
   * 1; `pages[0]` is page 2. Linked-edit (originId) propagation across outputs
   * applies to page 1 only — per-page edits stay local to their page.
   */
  pages?: DesignerPageContent[];
  /**
   * Vertical budget of this design's copy stack, as a multiple of the canvas
   * height — see `designer-doc/reflow`'s `typeBasisPx`. Stamped by the AI
   * Designer's composer (it is the only writer that knows the layout) and
   * carried onto every seeded format so a re-fit measures both canvases with
   * the rule the primary was actually composed under. Absent on manually
   * authored docs, which fall back to the plain geometric-mean basis.
   */
  typeBudget?: number;
  /**
   * Ruler guides, in document pixels.
   *
   * EDITOR STATE that happens to belong to the artboard rather than the
   * session — a guide follows the design so it is still there next time it is
   * opened. **No renderer reads this**, and none may: a guide that showed up in
   * an export would be a defect, not a feature.
   */
  guides?: { x: number[]; y: number[] };
}

export interface DesignerAttribution {
  source?: string;
  url?: string;
  downloadLocation?: string;
  author?: string;
  authorUrl?: string;
}

export interface DesignerCharacterReference {
  fileId: string;
  src: string;
  name?: string;
}

export interface DesignerDoc {
  version: number;
  mode: 'image' | 'video';
  outputs: (DesignerOutput | VideoOutput)[];
  /** Explicit Brand Kit id, null for General Mode, absent for legacy default resolution. */
  brandProfileId?: string | null;
  attribution?: DesignerAttribution;
  /** Video mode only. */
  characterReferences?: DesignerCharacterReference[];
  /**
   * Reusable symbol definitions, stored once for the whole document. Instances
   * reference them by id; editing one updates every instance.
   */
  symbols?: SymbolDefinition[];
}

/** Public aliases preserved from the former design-render.types.ts surface. */
export type DesignerPage = DesignerOutput;
export type DesignerPageBackground = DesignerBackground;

// ---------------------------------------------------------------------------
// TextRun
// ---------------------------------------------------------------------------
const textRunCommon = {
  text: z.string().max(MAX_TEXT_LEN),
  fontFamily: z.string().max(MAX_FONT_FAMILY_LEN).optional(),
  fontStyle: z.enum(['normal', 'italic']).optional(),
  fill: ColorSchema.optional(),
  underline: z.boolean().optional(),
  lineThrough: z.boolean().optional(),
};
const { strict: StrictTextRunSchema, lenient: LenientTextRunSchema } =
  dualObject(
    {
      ...textRunCommon,
      fontSize: strictNum(1, MAX_FONT_SIZE).optional(),
      fontWeight: strictNum(1, 1000).optional(),
    },
    {
      ...textRunCommon,
      // Optional in strict, optional in lenient — the renderer resolves
      // `run.fontSize ?? el.fontSize`, so stamping 16 onto a run that never
      // carried one SILENTLY shrank the line: an emphasised 96px headline
      // ("BUY 1 GET 1 FREE" with a cyan FREE) rendered at 16px, live.
      fontSize: lenientOptionalNum(1, MAX_FONT_SIZE),
      fontWeight: lenientOptionalNum(1, 1000),
    }
  );

// ---------------------------------------------------------------------------
// DesignerTextShadow
// ---------------------------------------------------------------------------
const { strict: StrictDesignerTextShadowSchema, lenient: LenientDesignerTextShadowSchema } =
  dualObject(
    {
      color: ColorSchema,
      blur: strictNum(0, MAX_DIMENSION),
      offsetX: strictNum(-MAX_DIMENSION, MAX_DIMENSION),
      offsetY: strictNum(-MAX_DIMENSION, MAX_DIMENSION),
    },
    {
      color: ColorSchema,
      blur: lenientNum(0, MAX_DIMENSION, 0),
      offsetX: lenientNum(-MAX_DIMENSION, MAX_DIMENSION, 0),
      offsetY: lenientNum(-MAX_DIMENSION, MAX_DIMENSION, 0),
    }
  );

// ---------------------------------------------------------------------------
// DesignerTextStroke
// ---------------------------------------------------------------------------
const { strict: StrictDesignerTextStrokeSchema, lenient: LenientDesignerTextStrokeSchema } =
  dualObject(
    {
      color: ColorSchema,
      width: strictNum(0, MAX_DIMENSION),
    },
    {
      color: ColorSchema,
      width: lenientNum(0, MAX_DIMENSION, 0),
    }
  );

// ---------------------------------------------------------------------------
// DesignerCrop
// ---------------------------------------------------------------------------
const { strict: StrictDesignerCropSchema, lenient: LenientDesignerCropSchema } =
  dualObject(
    {
      x: strictNum(-MAX_DIMENSION, MAX_DIMENSION),
      y: strictNum(-MAX_DIMENSION, MAX_DIMENSION),
      width: strictNum(0, MAX_DIMENSION),
      height: strictNum(0, MAX_DIMENSION),
    },
    {
      x: lenientNum(-MAX_DIMENSION, MAX_DIMENSION, 0),
      y: lenientNum(-MAX_DIMENSION, MAX_DIMENSION, 0),
      width: lenientNum(0, MAX_DIMENSION, 0),
      height: lenientNum(0, MAX_DIMENSION, 0),
    }
  );

// ---------------------------------------------------------------------------
// DesignerMask
// ---------------------------------------------------------------------------
const maskCommon = {
  type: z.enum(['shape', 'text']),
  shape: z
    .enum(['ellipse', 'rounded-rect', 'triangle', 'star', 'hexagon', 'heart'])
    .optional(),
  text: z.string().max(MAX_TEXT_LEN).optional(),
  fontFamily: z.string().max(MAX_FONT_FAMILY_LEN).optional(),
};
const { strict: StrictDesignerMaskSchema, lenient: LenientDesignerMaskSchema } =
  dualObject(
    {
      ...maskCommon,
      cornerRadius: strictNum(0, MAX_DIMENSION).optional(),
      fontWeight: strictNum(1, 1000).optional(),
    },
    {
      ...maskCommon,
      cornerRadius: lenientNum(0, MAX_DIMENSION, 0),
      fontWeight: lenientNum(1, 1000, 400),
    }
  );

// ---------------------------------------------------------------------------
// DesignerGradientStop
// ---------------------------------------------------------------------------
const { strict: StrictDesignerGradientStopSchema, lenient: LenientDesignerGradientStopSchema } =
  dualObject(
    {
      offset: strictNum(0, 1),
      color: ColorSchema,
    },
    {
      offset: lenientNum(0, 1, 0),
      color: ColorSchema,
    }
  );

// ---------------------------------------------------------------------------
// DesignerGradient
// ---------------------------------------------------------------------------
const gradientCommon = {
  type: z.enum(['linear', 'radial']),
};
const { strict: StrictDesignerGradientSchema, lenient: LenientDesignerGradientSchema } =
  dualObject(
    {
      ...gradientCommon,
      angle: strictNum(-360, 360).optional(),
      stops: z.array(StrictDesignerGradientStopSchema).max(64),
      focalX: strictNum(0, 1).optional(),
      focalY: strictNum(0, 1).optional(),
    },
    {
      ...gradientCommon,
      angle: lenientNum(-360, 360, 0),
      stops: z.array(LenientDesignerGradientStopSchema).max(64),
      focalX: lenientNum(0, 1, 0.5).optional(),
      focalY: lenientNum(0, 1, 0.5).optional(),
    }
  );

// ---------------------------------------------------------------------------
// FocalPoint
// ---------------------------------------------------------------------------
const { strict: StrictFocalPointSchema, lenient: LenientFocalPointSchema } =
  dualObject(
    {
      x: strictNum(0, 1),
      y: strictNum(0, 1),
    },
    {
      x: lenientNum(0, 1, 0.5),
      y: lenientNum(0, 1, 0.5),
    }
  );

// ---------------------------------------------------------------------------
// DesignerBackground / DesignerPageBackground
// ---------------------------------------------------------------------------
// Seed is an int32: the generator hashes with Math.imul, which truncates to
// 32 bits, so a wider bound would buy nothing.
const textureCommon = { type: z.enum(['grain', 'paper']) };
const { strict: StrictDesignerTextureSchema, lenient: LenientDesignerTextureSchema } =
  dualObject(
    {
      ...textureCommon,
      intensity: strictNum(0, 1).optional(),
      scale: strictNum(0.01, 100).optional(),
      seed: z.number().int().min(0).max(2147483647).optional(),
    },
    {
      ...textureCommon,
      intensity: lenientOptionalNum(0, 1),
      scale: lenientOptionalNum(0.01, 100),
      seed: lenientOptionalNum(0, 2147483647),
    }
  );

const backgroundCommon = {
  type: z.enum(['color', 'gradient', 'image']),
  color: ColorSchema.optional(),
  src: SrcSchema.optional(),
  fileId: z.string().max(200).optional(),
};
const { strict: StrictDesignerBackgroundSchema, lenient: LenientDesignerBackgroundSchema } =
  dualObject(
    {
      ...backgroundCommon,
      gradient: StrictDesignerGradientSchema.optional(),
      texture: StrictDesignerTextureSchema.optional(),
      // Cover-crop anchor for image backgrounds (renderer honors it, same as
      // image-element focalPoint), plus the centroid/intrinsic size a reflow
      // re-derives it from.
      focalPoint: StrictFocalPointSchema.optional(),
      subjectPoint: StrictFocalPointSchema.optional(),
      naturalWidth: strictNum(0, MAX_DIMENSION).optional(),
      naturalHeight: strictNum(0, MAX_DIMENSION).optional(),
    },
    {
      ...backgroundCommon,
      gradient: LenientDesignerGradientSchema.optional(),
      texture: LenientDesignerTextureSchema.optional(),
      focalPoint: LenientFocalPointSchema.optional(),
      subjectPoint: LenientFocalPointSchema.optional(),
      naturalWidth: lenientNum(0, MAX_DIMENSION, 0).optional(),
      naturalHeight: lenientNum(0, MAX_DIMENSION, 0).optional(),
    }
  );

// ---------------------------------------------------------------------------
// Layer compositing (doc v4)
// ---------------------------------------------------------------------------

export const BLEND_MODES = [
  'normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten',
  'color-dodge', 'color-burn', 'hard-light', 'soft-light',
  'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity',
  'dissolve', 'linear-burn', 'linear-dodge', 'vivid-light', 'linear-light',
  'pin-light', 'hard-mix', 'subtract', 'divide',
  'darker-color', 'lighter-color',
] as const;

const BlendModeSchema = z.enum(BLEND_MODES);

/**
 * The blend modes a VIDEO CLIP may carry: exactly the subset of
 * `DesignerBlendMode` that canvas composites natively. Both clip renderers
 * (the Konva overlay and the injected frame script) map these straight onto
 * `globalCompositeOperation` — the pixel-ops modes have no per-clip backdrop
 * pipeline on either side, so offering them would export differently from the
 * preview. `pixel-ops`' `NATIVE_BLEND_ORDER` is the same list; a spec pins
 * them together.
 */
export const CLIP_BLEND_MODES = [
  'normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten',
  'color-dodge', 'color-burn', 'hard-light', 'soft-light',
  'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity',
] as const;

export type ClipBlendMode = (typeof CLIP_BLEND_MODES)[number];

const ClipBlendModeSchema = z.enum(CLIP_BLEND_MODES);

const PatternSchema = z.object({
  preset: z.enum(['stripes', 'dots', 'grid', 'checker', 'noise']).optional(),
  src: SrcSchema.optional(),
  fileId: z.string().max(200).optional(),
  scale: z.number().min(0.01).max(100).optional(),
  angle: z.number().optional(),
  offsetX: z.number().optional(),
  offsetY: z.number().optional(),
  color: ColorSchema.optional(),
  background: ColorSchema.optional(),
});

const layerStyleShape = (gradient: z.ZodTypeAny) =>
  z.object({
    type: z.enum([
      'drop-shadow', 'inner-shadow', 'outer-glow', 'inner-glow',
      'stroke', 'bevel-emboss', 'satin', 'extrusion',
      'color-overlay', 'gradient-overlay', 'pattern-overlay',
      'noise',
    ]),
    enabled: z.boolean().optional(),
    color: ColorSchema.optional(),
    opacity: z.number().min(0).max(1).optional(),
    blendMode: BlendModeSchema.optional(),
    angle: z.number().optional(),
    useGlobalLight: z.boolean().optional(),
    distance: z.number().min(0).max(MAX_DIMENSION).optional(),
    spread: z.number().min(0).max(100).optional(),
    size: z.number().min(0).max(MAX_DIMENSION).optional(),
    scale: z.number().min(0.01).max(100).optional(),
    position: z.enum(['outside', 'inside', 'center']).optional(),
    style: z.enum(['outer-bevel', 'inner-bevel', 'emboss', 'pillow-emboss']).optional(),
    depth: z.number().min(0).max(1000).optional(),
    soften: z.number().min(0).max(100).optional(),
    highlightColor: ColorSchema.optional(),
    shadowColor: ColorSchema.optional(),
    gradient: gradient.optional(),
    pattern: PatternSchema.optional(),
  });

const fillStyleShape = (gradient: z.ZodTypeAny) =>
  z.object({
    type: z.enum(['solid', 'gradient', 'pattern']),
    color: ColorSchema.optional(),
    gradient: gradient.optional(),
    pattern: PatternSchema.optional(),
  });

const adjustmentShape = (gradient: z.ZodTypeAny) =>
  z.object({
    type: z.enum([
      'brightness-contrast', 'levels', 'curves', 'exposure',
      'hue-saturation', 'color-balance', 'black-white', 'photo-filter',
      'channel-mixer', 'selective-color', 'invert', 'posterize',
      'threshold', 'gradient-map', 'vibrance', 'clarity-dehaze',
    ]),
    values: z.record(z.string().max(40), z.number()).optional(),
    /** Photo Filter's tint. `applyAdjustment` has always read it. */
    color: ColorSchema.optional(),
    gradient: gradient.optional(),
    curves: z
      .record(
        z.string().max(20),
        z.array(z.object({ x: z.number(), y: z.number() })).max(32)
      )
      .optional(),
  });

// ---------------------------------------------------------------------------
// DesignerElement
// ---------------------------------------------------------------------------
const elementCommon = {
  id: z.string().max(200),
  // `path` (Pen tools) and `raster` (paint tools) were added in doc v3. Both are
  // additive: v2 documents keep validating unchanged.
  // `group`/`fill`/`adjustment` were added in doc v4 for Photoshop-parity
  // layers. Additive: v2/v3 documents keep validating unchanged.
  type: z.enum([
    'text', 'image', 'shape', 'icon', 'path', 'raster',
    'group', 'fill', 'adjustment',
    // doc v6 — additive, so v5 documents keep validating unchanged.
    'symbol',
  ]),
  name: z.string().max(200).optional(),
  // NOT deprecated: the cross-format reflow move-unit, deliberately separate
  // from `parentId` (the Photoshop layer folder). See the field's doc comment
  // on `DesignerElement` — no migration converts one into the other.
  groupId: z.string().max(200).optional(),
  parentId: z.string().max(200).optional(),
  symbolId: z.string().max(200).optional(),
  blendMode: BlendModeSchema.optional(),
  clipped: z.boolean().optional(),
  collapsed: z.boolean().optional(),
  flipX: z.boolean().optional(),
  flipY: z.boolean().optional(),

  // text
  text: z.string().max(MAX_TEXT_LEN).optional(),
  fontFamily: z.string().max(MAX_FONT_FAMILY_LEN).optional(),
  fontStyle: z.enum(['normal', 'italic']).optional(),
  fill: ColorSchema.optional(),
  align: z.enum(['left', 'center', 'right', 'justify']).optional(),
  verticalAlign: z.enum(['top', 'middle', 'bottom']).optional(),
  textOrientation: z.enum(['horizontal', 'vertical']).optional(),
  textPath: z.string().max(MAX_TEXT_LEN).optional(),
  textTransform: z.enum(['none', 'uppercase', 'lowercase', 'capitalize']).optional(),
  paragraphSpacing: z.number().min(0).max(500).optional(),
  firstLineIndent: z.number().min(0).max(500).optional(),
  autoFit: z.boolean().optional(),
  autoFitPrevious: z.boolean().nullable().optional(),

  // image
  src: SrcSchema.optional(),
  fileId: z.string().max(200).optional(),
  qr: QrCodeSettingsSchema.optional(),
  // Four numbers and nothing else — this is interpolated straight into SVG
  // markup, so it is validated as a shape, not merely as a string.
  viewBox: z
    .string()
    .regex(/^-?\d+(\.\d+)? -?\d+(\.\d+)? \d+(\.\d+)? \d+(\.\d+)?$/)
    .optional(),
  fitMode: z.enum(['contain', 'cover', 'fill']).optional(),
  alt: z.string().max(500).optional(),

  // Painted layer mask (bitmap stencil) — see `maskSrc` on DesignerElement.
  maskSrc: SrcSchema.optional(),
  maskFileId: z.string().max(200).optional(),
  maskEnabled: z.boolean().optional(),

  // Non-destructive filter stack — see `smartFilters` on DesignerElement.
  smartFilters: SmartFilterStackSchema,
  originalSrc: SrcSchema.optional(),
  originalFileId: z.string().max(200).optional(),

  // shape
  shape: z
    .enum(['rect', 'ellipse', 'line', 'star', 'triangle', 'polygon'])
    .optional(),
  sides: z.number().int().min(3).max(64).optional(),

  // path (Pen tools) — bezier nodes in element-local coordinates
  nodes: z
    .array(
      z.object({
        x: z.number(),
        y: z.number(),
        inX: z.number().optional(),
        inY: z.number().optional(),
        outX: z.number().optional(),
        outY: z.number().optional(),
      })
    )
    .max(MAX_PATH_NODES)
    .optional(),
  subpaths: z
    .array(
      z.array(
        z.object({
          x: z.number(),
          y: z.number(),
          inX: z.number().optional(),
          inY: z.number().optional(),
          outX: z.number().optional(),
          outY: z.number().optional(),
        })
      ).max(MAX_PATH_NODES)
    )
    .max(64)
    .optional(),
  fillRule: z.enum(['nonzero', 'evenodd']).optional(),
  closed: z.boolean().optional(),
  innerRatio: z.number().min(0.05).max(0.95).optional(),
  stroke: ColorSchema.optional(),

  // reflow / linked-by-default
  originId: z.string().max(200).optional(),
  productSceneId: z.string().max(200).optional(),
  productSceneProductId: z.string().max(200).optional(),
  anchor: z
    .enum([
      'top-left',
      'top-center',
      'top-right',
      'center-left',
      'center',
      'center-right',
      'bottom-left',
      'bottom-center',
      'bottom-right',
    ])
    .optional(),
};

const elementStrictNumeric = {
  x: strictNum(-MAX_DIMENSION, MAX_DIMENSION),
  y: strictNum(-MAX_DIMENSION, MAX_DIMENSION),
  width: strictNum(0, MAX_DIMENSION),
  height: strictNum(0, MAX_DIMENSION),
  rotation: strictNum(-360000, 360000),
  opacity: strictNum(0, 1),
  locked: z.boolean(),
  hidden: z.boolean(),
};

const elementStrictOptionalNumeric = {
  fontSize: strictNum(1, MAX_FONT_SIZE).optional(),
  autoFitMinFontSize: strictNum(1, MAX_FONT_SIZE).optional(),
  autoFitPreviousMinFontSize: strictNum(1, MAX_FONT_SIZE).optional(),
  fontWeight: strictNum(1, 1000).optional(),
  lineHeight: strictNum(0, 100).optional(),
  letterSpacing: strictNum(-MAX_DIMENSION, MAX_DIMENSION).optional(),
  textScaleX: strictNum(0.1, 10).optional(),
  curve: strictNum(-1000, 1000).optional(),
  borderRadius: z
    .union([
      strictNum(0, MAX_DIMENSION),
      z.tuple([
        strictNum(0, MAX_DIMENSION),
        strictNum(0, MAX_DIMENSION),
        strictNum(0, MAX_DIMENSION),
        strictNum(0, MAX_DIMENSION),
      ]),
    ])
    .optional(),
  strokeWidth: strictNum(0, MAX_DIMENSION).optional(),
  naturalWidth: strictNum(0, MAX_DIMENSION).optional(),
  naturalHeight: strictNum(0, MAX_DIMENSION).optional(),
};

const elementLenientNumeric = {
  x: lenientNum(-MAX_DIMENSION, MAX_DIMENSION, 0),
  y: lenientNum(-MAX_DIMENSION, MAX_DIMENSION, 0),
  width: lenientNum(0, MAX_DIMENSION, 0),
  height: lenientNum(0, MAX_DIMENSION, 0),
  rotation: lenientNum(-360000, 360000, 0),
  opacity: lenientNum(0, 1, 1),
  locked: z.boolean().catch(false),
  hidden: z.boolean().catch(false),
  fontSize: lenientOptionalNum(1, MAX_FONT_SIZE),
  autoFitMinFontSize: lenientOptionalNum(1, MAX_FONT_SIZE),
  autoFitPreviousMinFontSize: lenientOptionalNum(1, MAX_FONT_SIZE),
  fontWeight: lenientOptionalNum(1, 1000),
  lineHeight: lenientOptionalNum(0, 100),
  letterSpacing: lenientOptionalNum(-MAX_DIMENSION, MAX_DIMENSION),
  textScaleX: lenientOptionalNum(0.1, 10),
  curve: lenientOptionalNum(-1000, 1000),
  borderRadius: z
    .union([
      lenientNum(0, MAX_DIMENSION, 0),
      z.tuple([
        lenientNum(0, MAX_DIMENSION, 0),
        lenientNum(0, MAX_DIMENSION, 0),
        lenientNum(0, MAX_DIMENSION, 0),
        lenientNum(0, MAX_DIMENSION, 0),
      ]),
    ])
    .optional(),
  strokeWidth: lenientOptionalNum(0, MAX_DIMENSION),
  naturalWidth: lenientOptionalNum(0, MAX_DIMENSION),
  naturalHeight: lenientOptionalNum(0, MAX_DIMENSION),
};

const elementStrictNested = {
  richText: z.array(StrictTextRunSchema).max(MAX_RICH_TEXT_RUNS).optional(),
  textShadow: StrictDesignerTextShadowSchema.optional(),
  textStroke: StrictDesignerTextStrokeSchema.optional(),
  crop: StrictDesignerCropSchema.optional(),
  focalPoint: StrictFocalPointSchema.optional(),
  subjectPoint: StrictFocalPointSchema.optional(),
  mask: StrictDesignerMaskSchema.optional(),
  fillGradient: StrictDesignerGradientSchema.optional(),
  // drift-resolved: boxShadow present in frontend, absent server copy
  boxShadow: StrictDesignerTextShadowSchema.optional(),
  backdropFilter: z
    .object({
      blur: strictNum(0, 200).optional(),
      saturate: strictNum(0, 4).optional(),
    })
    .optional(),
  styles: z.array(layerStyleShape(StrictDesignerGradientSchema)).max(MAX_LAYER_STYLES).optional(),
  fillStyle: fillStyleShape(StrictDesignerGradientSchema).optional(),
  adjustment: adjustmentShape(StrictDesignerGradientSchema).optional(),
  strokeStyle: StrokeStyleSchema,
  warp: WarpSchema,
  symbolOverrides: SymbolOverridesSchema,
  slot: SlotSchema,
  filters: FiltersSchema,
};

const elementLenientNested = {
  richText: z.array(LenientTextRunSchema).max(MAX_RICH_TEXT_RUNS).optional(),
  textShadow: LenientDesignerTextShadowSchema.optional(),
  textStroke: LenientDesignerTextStrokeSchema.optional(),
  crop: LenientDesignerCropSchema.optional(),
  focalPoint: LenientFocalPointSchema.optional(),
  subjectPoint: LenientFocalPointSchema.optional(),
  mask: LenientDesignerMaskSchema.optional(),
  fillGradient: LenientDesignerGradientSchema.optional(),
  boxShadow: LenientDesignerTextShadowSchema.optional(),
  backdropFilter: z
    .object({
      blur: lenientNum(0, 200, 0).optional(),
      saturate: lenientNum(0, 4, 1).optional(),
    })
    .optional(),
  styles: z.array(layerStyleShape(LenientDesignerGradientSchema)).max(MAX_LAYER_STYLES).optional(),
  fillStyle: fillStyleShape(LenientDesignerGradientSchema).optional(),
  adjustment: adjustmentShape(LenientDesignerGradientSchema).optional(),
  strokeStyle: StrokeStyleSchema,
  warp: WarpSchema,
  symbolOverrides: SymbolOverridesSchema,
  slot: SlotSchema,
  filters: FiltersSchema,
};

const { strict: strictElement, lenient: lenientElement } = dualObject(
  {
    ...elementCommon,
    ...elementStrictNumeric,
    ...elementStrictOptionalNumeric,
    ...elementStrictNested,
  },
  {
    ...elementCommon,
    ...elementLenientNumeric,
    ...elementLenientNested,
  }
);

// Unguarded strict element: the ops schema (.omit() patch shapes) must derive
// from this, not from StrictDesignerElementSchema — zod 4 carries refinements
// on the object itself (no ZodEffects wrapper) and .omit() throws on objects
// with checks. The icon-src guard does not apply to partial patches anyway.
export const StrictDesignerElementBaseSchema = strictElement;

/**
 * Raw SVG markup in `src` is only meaningful on `icon` elements (see
 * svg-src.ts) — anywhere else it would pass SrcSchema yet never load.
 */
const iconSrcGuard = (
  el: { type?: string; src?: string },
  ctx: z.RefinementCtx
) => {
  if (el.src && el.type !== 'icon' && isSvgMarkupSrc(el.src)) {
    ctx.addIssue({
      code: 'custom',
      message: 'raw SVG markup src is only valid on icon elements',
      path: ['src'],
    });
  }
};

/** The icon-src guard as a combinator, for element schema flavours that
 *  still need object methods (.omit etc.) before refining. */
export const withIconSrcGuard = <T extends z.ZodTypeAny>(schema: T) =>
  schema.superRefine((el: { type?: string; src?: string }, ctx) =>
    iconSrcGuard(el, ctx)
  );

const StrictDesignerElementSchema = withIconSrcGuard(strictElement);
const LenientDesignerElementSchema = withIconSrcGuard(lenientElement);

// ---------------------------------------------------------------------------
// StickerFrame
// ---------------------------------------------------------------------------
const { strict: StrictStickerFrameSchema, lenient: LenientStickerFrameSchema } =
  dualObject(
    {
      url: SrcSchema,
      durationMs: strictNum(0, MAX_VIDEO_DURATION_MS),
    },
    {
      url: SrcSchema,
      durationMs: lenientNum(0, MAX_VIDEO_DURATION_MS, 0),
    }
  );

// ---------------------------------------------------------------------------
// CaptionWord
// ---------------------------------------------------------------------------
const { strict: StrictCaptionWordSchema, lenient: LenientCaptionWordSchema } =
  dualObject(
    {
      word: z.string().max(200),
      startMs: strictNum(0, MAX_VIDEO_DURATION_MS),
      endMs: strictNum(0, MAX_VIDEO_DURATION_MS),
    },
    {
      word: z.string().max(200),
      startMs: lenientNum(0, MAX_VIDEO_DURATION_MS, 0),
      endMs: lenientNum(0, MAX_VIDEO_DURATION_MS, 0),
    }
  );

// ---------------------------------------------------------------------------
// Transition
// ---------------------------------------------------------------------------
const transitionCommon = {
  type: z.enum(['cut', 'fade', 'dissolve', 'slide', 'wipe', 'zoom', 'blur']),
  direction: z.enum(['left', 'right', 'up', 'down']).optional(),
};
const { strict: StrictTransitionSchema, lenient: LenientTransitionSchema } =
  dualObject(
    {
      ...transitionCommon,
      durationMs: strictNum(0, MAX_VIDEO_DURATION_MS),
    },
    {
      ...transitionCommon,
      durationMs: lenientNum(0, MAX_VIDEO_DURATION_MS, 0),
    }
  );

// ---------------------------------------------------------------------------
// Keyframe
// ---------------------------------------------------------------------------
const easeHandle = z.tuple([z.number().finite(), z.number().finite()]);
const EaseSchema = z.union([
  z.enum(['linear', 'easeInOut', 'easeIn', 'easeOut']),
  z.object({ in: easeHandle.optional(), out: easeHandle.optional() }).strict(),
]);
const KeyframeAnimationPresetBaseSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite(),
  height: z.number().finite(),
  rotation: z.number().finite(),
  fontSize: z.number().finite(),
}).strict();
const KeyframeAnimationPresetSchema = z.object({
  name: z.string().min(1).max(100),
  category: z.enum(['entrance', 'emphasis', 'exit']),
  loop: z.boolean().optional(),
  base: KeyframeAnimationPresetBaseSchema.optional(),
}).strict();

const { strict: StrictKeyframeSchema, lenient: LenientKeyframeSchema } =
  dualObject(
    {
      tMs: strictNum(0, MAX_VIDEO_DURATION_MS),
      props: z.record(z.string(), z.number().finite()),
      ease: EaseSchema.optional(),
      animationPreset: KeyframeAnimationPresetSchema.optional(),
    },
    {
      tMs: lenientNum(0, MAX_VIDEO_DURATION_MS, 0),
      // A NaN prop serializes to null over JSON; lenient parse drops such
      // entries (interpolation falls back to the clip's base value) instead
      // of rejecting the whole document on every save.
      props: z.preprocess(
        (v) =>
          v && typeof v === 'object' && !Array.isArray(v)
            ? Object.fromEntries(
                Object.entries(v as Record<string, unknown>).filter(
                  ([, n]) => typeof n === 'number' && Number.isFinite(n)
                )
              )
            : v,
        z.record(z.string(), z.number().finite())
      ),
      ease: EaseSchema.optional(),
      animationPreset: KeyframeAnimationPresetSchema.optional(),
    }
  );

const MotionPathPointSchema = z.object({
  x: strictNum(-MAX_DIMENSION, MAX_DIMENSION),
  y: strictNum(-MAX_DIMENSION, MAX_DIMENSION),
  tMs: strictNum(0, MAX_VIDEO_DURATION_MS),
}).strict();

export const MotionPathSchema = z.object({
  points: z.array(MotionPathPointSchema).max(MAX_MOTION_PATH_POINTS),
  ease: z.enum(['linear', 'easeInOut', 'easeIn', 'easeOut']).optional(),
  followRotation: z.boolean().optional(),
  timeOffsetMs: strictNum(0, MAX_VIDEO_DURATION_MS).optional(),
  timeDurationMs: strictNum(0, MAX_VIDEO_DURATION_MS).optional(),
  startDx: strictNum(-2 * MAX_DIMENSION, 2 * MAX_DIMENSION).optional(),
  startDy: strictNum(-2 * MAX_DIMENSION, 2 * MAX_DIMENSION).optional(),
  startRotation: strictNum(-360, 360).optional(),
  startAngle: strictNum(-360, 360).optional(),
}).strict();

// ---------------------------------------------------------------------------
// SpeedCurvePoint
// ---------------------------------------------------------------------------
const { strict: StrictSpeedCurvePointSchema, lenient: LenientSpeedCurvePointSchema } =
  dualObject(
    {
      atMs: strictNum(0, MAX_VIDEO_DURATION_MS),
      speed: strictNum(0.1, 10),
    },
    {
      atMs: lenientNum(0, MAX_VIDEO_DURATION_MS, 0),
      speed: lenientNum(0.1, 10, 1),
    }
  );

// ---------------------------------------------------------------------------
// VideoClip
// ---------------------------------------------------------------------------
const VideoTextExtrusionSchema = z.object({
  depth: z.number().finite().min(0).max(200),
  angle: z.number().finite().min(0).max(360).optional(),
  color: ColorSchema.optional(),
  opacity: z.number().finite().min(0).max(1).optional(),
});

const clipCommon = {
  id: z.string().max(200),
  // Format-local grouping (doc v10) — unlike originId, never propagates.
  groupId: z.string().max(200).optional(),
  /**
   * Cross-output link key (video variants): clips cloned by addOutput share
   * the source clip's originId, so a content/style edit on one variant can
   * propagate to its siblings (mirrors DesignerElement.originId).
   */
  originId: z.string().max(200).optional(),
  src: SrcSchema.optional(),
  fileId: z.string().max(200).optional(),
  // Provenance of a landed generated clip: insertion is idempotent per job id
  // so a re-attached poll and the originating live poll cannot both insert.
  jobId: z.string().max(200).optional(),
  qr: QrCodeSettingsSchema.optional(),
  // Media-type hint for extensionless sources (see the VideoClip interface) —
  // additive, so docs saved before it existed keep validating unchanged.
  mediaType: z.enum(['video', 'image']).optional(),
  maskSrc: SrcSchema.optional(),
  maskFileId: z.string().max(200).optional(),
  maskEnabled: z.boolean().optional(),
  smartFilters: SmartFilterStackSchema,
  originalSrc: SrcSchema.optional(),
  originalFileId: z.string().max(200).optional(),
  motionBlur: z
    .object({
      enabled: z.boolean().optional(),
      shutterAngle: z.number().finite().min(0).max(360).optional(),
      samples: z.number().finite().min(1).max(MAX_MOTION_BLUR_SAMPLES).optional(),
    })
    .optional(),
  text: z.string().max(MAX_TEXT_LEN).optional(),
  textOrientation: z.enum(['horizontal', 'vertical']).optional(),
  // TTS provenance (script + voice + optional tone/provider pin) for
  // voiceover clips — additive, so docs saved before the field existed keep
  // validating unchanged.
  voiceover: z
    .object({
      script: z.string().max(MAX_TEXT_LEN),
      voice: z.string().max(200),
      instructions: z.string().max(2000).optional(),
      provider: z.string().max(100).optional(),
    })
    .optional(),
  fontFamily: z.string().max(MAX_FONT_FAMILY_LEN).optional(),
  fontStyle: z.enum(['normal', 'italic']).optional(),
  textExtrusion: VideoTextExtrusionSchema.optional(),
  fill: ColorSchema.optional(),
  // Optional-additive doc v9: text clips accept the same four alignments as
  // image text. Shape gradients live in the strict/lenient nested maps below.
  align: z.enum(['left', 'center', 'right', 'justify']).optional(),
  reverse: z.boolean().optional(),
  // The frame renderer already honours these on clips; they were only ever
  // missing from the contract.
  fitMode: z.enum(['contain', 'cover', 'fill']).optional(),
  // Native-only blend modes (doc v7) — additive, so earlier documents keep
  // validating unchanged. Pixel-ops modes are deliberately not offered here.
  blendMode: ClipBlendModeSchema.optional(),
  // Shape clips (doc v5) — additive, so v4 documents keep validating.
  shape: z
    .enum(['rect', 'ellipse', 'line', 'star', 'triangle', 'polygon'])
    .optional(),
  stroke: ColorSchema.optional(),
  // Progressive text reveal (typewriter) — additive, one small closed shape
  // with nothing worth a lenient variant (same rule as WarpSchema).
  textReveal: z
    .object({
      mode: z.enum(['chars', 'words']),
      durationMs: z.number().finite().min(0).max(MAX_VIDEO_DURATION_MS).optional(),
      offsetMs: z.number().finite().min(0).max(MAX_VIDEO_DURATION_MS).optional(),
    })
    .optional(),
};



const clipStrictNumeric = {
  startMs: strictNum(0, MAX_VIDEO_DURATION_MS),
  endMs: strictNum(0, MAX_VIDEO_DURATION_MS),
};

const clipStrictOptionalNumeric = {
  trimInMs: strictNum(0, MAX_VIDEO_DURATION_MS).optional(),
  trimOutMs: strictNum(0, MAX_VIDEO_DURATION_MS).optional(),
  x: strictNum(-MAX_DIMENSION, MAX_DIMENSION).optional(),
  y: strictNum(-MAX_DIMENSION, MAX_DIMENSION).optional(),
  width: strictNum(0, MAX_DIMENSION).optional(),
  height: strictNum(0, MAX_DIMENSION).optional(),
  rotation: strictNum(-360000, 360000).optional(),
  opacity: strictNum(0, 1).optional(),
  fontSize: strictNum(1, MAX_FONT_SIZE).optional(),
  // drift-resolved: fontWeight present in frontend, absent server copy
  fontWeight: strictNum(1, 1000).optional(),
  sides: strictNum(3, 64).optional(),
  innerRatio: strictNum(0.05, 0.95).optional(),
  strokeWidth: strictNum(0, MAX_DIMENSION).optional(),
  borderRadius: z
    .union([
      strictNum(0, MAX_DIMENSION),
      z.tuple([
        strictNum(0, MAX_DIMENSION),
        strictNum(0, MAX_DIMENSION),
        strictNum(0, MAX_DIMENSION),
        strictNum(0, MAX_DIMENSION),
      ]),
    ])
    .optional(),
  volume: strictNum(0, 1).optional(),
  fadeInMs: strictNum(0, MAX_VIDEO_DURATION_MS).optional(),
  fadeOutMs: strictNum(0, MAX_VIDEO_DURATION_MS).optional(),
  naturalWidth: strictNum(0, MAX_DIMENSION).optional(),
  naturalHeight: strictNum(0, MAX_DIMENSION).optional(),
  speed: StrictClipSpeedSchema.optional(),
  freezeAtMs: strictNum(0, MAX_VIDEO_DURATION_MS).optional(),
};

const clipLenientNumeric = {
  startMs: lenientNum(0, MAX_VIDEO_DURATION_MS, 0),
  endMs: lenientNum(0, MAX_VIDEO_DURATION_MS, 0),
  trimInMs: lenientOptionalNum(0, MAX_VIDEO_DURATION_MS),
  trimOutMs: lenientOptionalNum(0, MAX_VIDEO_DURATION_MS),
  x: lenientOptionalNum(-MAX_DIMENSION, MAX_DIMENSION),
  y: lenientOptionalNum(-MAX_DIMENSION, MAX_DIMENSION),
  width: lenientOptionalNum(0, MAX_DIMENSION),
  height: lenientOptionalNum(0, MAX_DIMENSION),
  rotation: lenientOptionalNum(-360000, 360000),
  opacity: lenientOptionalNum(0, 1),
  fontSize: lenientOptionalNum(1, MAX_FONT_SIZE),
  fontWeight: lenientOptionalNum(1, 1000),
  sides: lenientOptionalNum(3, 64),
  innerRatio: lenientOptionalNum(0.05, 0.95),
  strokeWidth: lenientOptionalNum(0, MAX_DIMENSION),
  borderRadius: z
    .union([
      lenientNum(0, MAX_DIMENSION, 0),
      z.tuple([
        lenientNum(0, MAX_DIMENSION, 0),
        lenientNum(0, MAX_DIMENSION, 0),
        lenientNum(0, MAX_DIMENSION, 0),
        lenientNum(0, MAX_DIMENSION, 0),
      ]),
    ])
    .optional(),
  volume: lenientOptionalNum(0, 1),
  fadeInMs: lenientOptionalNum(0, MAX_VIDEO_DURATION_MS),
  fadeOutMs: lenientOptionalNum(0, MAX_VIDEO_DURATION_MS),
  naturalWidth: lenientOptionalNum(0, MAX_DIMENSION),
  naturalHeight: lenientOptionalNum(0, MAX_DIMENSION),
  speed: lenientClipSpeed(),
  freezeAtMs: lenientOptionalNum(0, MAX_VIDEO_DURATION_MS),
};

const clipStrictNested = {
  crop: StrictDesignerCropSchema.optional(),
  focalPoint: StrictFocalPointSchema.optional(),
  fillGradient: StrictDesignerGradientSchema.optional(),
  textStroke: StrictDesignerTextStrokeSchema.optional(),
  keyframes: z.array(StrictKeyframeSchema).max(1000).optional(),
  motionPath: MotionPathSchema.optional(),
  // Speed ramp points (doc v7) — additive, so earlier clips keep validating.
  speedCurve: z.array(StrictSpeedCurvePointSchema).max(100).optional(),
  transitionIn: StrictTransitionSchema.optional(),
  transitionOut: StrictTransitionSchema.optional(),
  filters: FiltersSchema,
  frames: z.array(StrictStickerFrameSchema).max(1000).optional(),
  words: z.array(StrictCaptionWordSchema).max(10000).optional(),
  /**
   * Elapsed caption time before this clip starts. A split continuation keeps
   * the original `words` untouched (a caption draws every word) and advances
   * this offset instead, so the line does not reflow at the cut. Clip-local:
   * never propagates to a linked variant.
   */
  wordsOffsetMs: strictNum(0, MAX_VIDEO_DURATION_MS).optional(),
  captionStyle: CaptionStyleSchema,
  beats: BeatsSchema,
};

const clipLenientNested = {
  crop: LenientDesignerCropSchema.optional(),
  focalPoint: LenientFocalPointSchema.optional(),
  fillGradient: LenientDesignerGradientSchema.optional(),
  textStroke: LenientDesignerTextStrokeSchema.optional(),
  keyframes: z.array(LenientKeyframeSchema).max(1000).optional(),
  motionPath: MotionPathSchema.optional(),
  speedCurve: z.array(LenientSpeedCurvePointSchema).max(100).optional(),
  transitionIn: LenientTransitionSchema.optional(),
  transitionOut: LenientTransitionSchema.optional(),
  filters: FiltersSchema,
  frames: z.array(LenientStickerFrameSchema).max(1000).optional(),
  words: z.array(LenientCaptionWordSchema).max(10000).optional(),
  wordsOffsetMs: lenientOptionalNum(0, MAX_VIDEO_DURATION_MS),
  captionStyle: CaptionStyleSchema,
  beats: BeatsSchema,
};

const { strict: StrictVideoClipSchema, lenient: LenientVideoClipSchema } =
  dualObject(
    {
      ...clipCommon,
      ...clipStrictNumeric,
      ...clipStrictOptionalNumeric,
      ...clipStrictNested,
    },
    {
      ...clipCommon,
      ...clipLenientNumeric,
      ...clipLenientNested,
    }
  );

// ---------------------------------------------------------------------------
// VideoTrack
// ---------------------------------------------------------------------------
const trackCommon = {
  id: z.string().max(200),
  type: z.enum(['video', 'image', 'text', 'audio', 'sticker', 'caption', 'shape', 'raster']),
  autoDuck: z.boolean().optional(),
  // Rename/mute (track management) — optional in both strict and lenient, so
  // docs written before the fields existed keep validating unchanged.
  name: z.string().max(200).optional(),
  muted: z.boolean().optional(),
  // Lock/hide (track management) — same optional-additive rule as name/muted.
  locked: z.boolean().optional(),
  hidden: z.boolean().optional(),
};
const { strict: StrictVideoTrackSchema, lenient: LenientVideoTrackSchema } =
  dualObject(
    {
      ...trackCommon,
      clips: z.array(StrictVideoClipSchema).max(MAX_CLIPS_PER_TRACK),
      gain: strictNum(0, 2).optional(),
    },
    {
      ...trackCommon,
      clips: z.array(LenientVideoClipSchema).max(MAX_CLIPS_PER_TRACK),
      gain: lenientNum(0, 2, 1),
    }
  );

// ---------------------------------------------------------------------------
// VideoMarker
// ---------------------------------------------------------------------------
const markerCommon = {
  id: z.string().max(200),
  name: z.string().max(200).optional(),
};
const { strict: StrictVideoMarkerSchema, lenient: LenientVideoMarkerSchema } =
  dualObject(
    {
      ...markerCommon,
      tMs: strictNum(0, MAX_VIDEO_DURATION_MS),
    },
    {
      ...markerCommon,
      tMs: lenientNum(0, MAX_VIDEO_DURATION_MS, 0),
    }
  );

// ---------------------------------------------------------------------------
// VideoOutput
// ---------------------------------------------------------------------------
const videoOutputCommon = {
  id: z.string().max(200),
  frozen: z.boolean().optional(),
  formatId: z.string().max(64),
  name: z.string().max(200),
};
const { strict: StrictVideoOutputSchema, lenient: LenientVideoOutputSchema } =
  dualObject(
    {
      ...videoOutputCommon,
      width: strictNum(1, MAX_DIMENSION),
      height: strictNum(1, MAX_DIMENSION),
      fps: strictNum(1, 240),
      durationMs: strictNum(0, MAX_VIDEO_DURATION_MS),
      tracks: z.array(StrictVideoTrackSchema).max(MAX_TRACKS),
      markers: z.array(StrictVideoMarkerSchema).max(200).optional(),
      bg: StrictDesignerBackgroundSchema.optional(),
    },
    {
      ...videoOutputCommon,
      width: lenientNum(1, MAX_DIMENSION, 1080),
      height: lenientNum(1, MAX_DIMENSION, 1080),
      fps: lenientNum(1, 240, 30),
      durationMs: lenientNum(0, MAX_VIDEO_DURATION_MS, 10000),
      tracks: z.array(LenientVideoTrackSchema).max(MAX_TRACKS),
      markers: z.array(LenientVideoMarkerSchema).max(200).optional(),
      bg: LenientDesignerBackgroundSchema.optional(),
    }
  );

// ---------------------------------------------------------------------------
// DesignerPageContent (v8 — image outputs only)
// ---------------------------------------------------------------------------
const designerPageContentCommon = {
  id: z.string().max(200),
  name: z.string().max(200).optional(),
};
const { strict: StrictDesignerPageContentSchema, lenient: LenientDesignerPageContentSchema } =
  dualObject(
    {
      ...designerPageContentCommon,
      background: StrictDesignerBackgroundSchema.optional(),
      children: z.array(StrictDesignerElementSchema).max(MAX_ELEMENTS_PER_OUTPUT),
    },
    {
      ...designerPageContentCommon,
      background: LenientDesignerBackgroundSchema.optional(),
      children: z.array(LenientDesignerElementSchema).max(MAX_ELEMENTS_PER_OUTPUT),
    }
  );

// ---------------------------------------------------------------------------
// DesignerOutput
// ---------------------------------------------------------------------------
const designerOutputCommon = {
  id: z.string().max(200),
  frozen: z.boolean().optional(),
  contentLinkGroup: z.string().max(200).optional(),
  formatId: z.string().max(64),
  name: z.string().max(200),
  background: ColorSchema,
};
const { strict: StrictDesignerOutputSchema, lenient: LenientDesignerOutputSchema } =
  dualObject(
    {
      ...designerOutputCommon,
      width: strictNum(1, MAX_DIMENSION),
      height: strictNum(1, MAX_DIMENSION),
      bg: StrictDesignerBackgroundSchema.optional(),
      typeBudget: strictNum(0, 100).optional(),
      guides: z
        .object({
          x: z.array(strictNum(-MAX_DIMENSION, MAX_DIMENSION)).max(200),
          y: z.array(strictNum(-MAX_DIMENSION, MAX_DIMENSION)).max(200),
        })
        .optional(),
      children: z.array(StrictDesignerElementSchema).max(MAX_ELEMENTS_PER_OUTPUT),
      // Page 1 is `children` itself, so the extras array caps one short of the
      // per-output page budget.
      pages: z
        .array(StrictDesignerPageContentSchema)
        .max(MAX_PAGES_PER_OUTPUT - 1)
        .optional(),
    },
    {
      ...designerOutputCommon,
      width: lenientNum(1, MAX_DIMENSION, 1080),
      height: lenientNum(1, MAX_DIMENSION, 1080),
      bg: LenientDesignerBackgroundSchema.optional(),
      typeBudget: lenientNum(0, 100, 0).optional(),
      guides: z
        .object({
          x: z.array(lenientNum(-MAX_DIMENSION, MAX_DIMENSION, 0)).max(200),
          y: z.array(lenientNum(-MAX_DIMENSION, MAX_DIMENSION, 0)).max(200),
        })
        .optional(),
      children: z.array(LenientDesignerElementSchema).max(MAX_ELEMENTS_PER_OUTPUT),
      pages: z
        .array(LenientDesignerPageContentSchema)
        .max(MAX_PAGES_PER_OUTPUT - 1)
        .optional(),
    }
  );

// ---------------------------------------------------------------------------
// DesignerAttribution
// ---------------------------------------------------------------------------
const attributionCommon = {
  source: z.string().max(200).optional(),
  url: z.string().max(2048).optional(),
  downloadLocation: z.string().max(2048).optional(),
  author: z.string().max(200).optional(),
  authorUrl: z.string().max(2048).optional(),
};
const { strict: StrictDesignerAttributionSchema, lenient: LenientDesignerAttributionSchema } =
  dualObject(attributionCommon, attributionCommon);

// ---------------------------------------------------------------------------
// Doc
// ---------------------------------------------------------------------------
const characterReferenceCommon = {
  fileId: z.string().min(1).max(200),
  src: SrcSchema,
  name: z.string().min(1).max(200).optional(),
};
const { strict: StrictCharacterReferenceSchema, lenient: LenientCharacterReferenceSchema } =
  dualObject(characterReferenceCommon, characterReferenceCommon);

const docCommon = {
  version: z.number().int().min(1).max(DESIGNER_DOC_VERSION),
  mode: z.literal('image'),
  brandProfileId: z.string().max(100).nullable().optional(),
};
const { strict: ImageDocStrictSchema, lenient: ImageDocLenientSchema } = dualObject(
  {
    ...docCommon,
    outputs: z.array(StrictDesignerOutputSchema).min(1).max(MAX_OUTPUTS),
    attribution: StrictDesignerAttributionSchema.optional(),
    symbols: z.array(symbolDefinitionShape(StrictDesignerElementSchema)).max(200).optional(),
    characterReferences: z.never().optional(),
  },
  {
    ...docCommon,
    outputs: z.array(LenientDesignerOutputSchema).min(1).max(MAX_OUTPUTS),
    attribution: LenientDesignerAttributionSchema.optional(),
    symbols: z.array(symbolDefinitionShape(LenientDesignerElementSchema)).max(200).optional(),
    characterReferences: z.never().optional(),
  }
);

const videoDocCommon = {
  version: z.number().int().min(1).max(DESIGNER_DOC_VERSION),
  mode: z.literal('video'),
  brandProfileId: z.string().max(100).nullable().optional(),
};

/**
 * Pages are an image-mode construct (v8). The strict output shape already
 * rejects the key as unknown; this guard makes the lenient (passthrough)
 * video schema refuse it too, instead of silently carrying a field no video
 * renderer reads.
 */
const rejectVideoPages = <T extends z.ZodTypeAny>(schema: T) =>
  schema.superRefine((doc: any, ctx) => {
    const outputs = Array.isArray(doc?.outputs) ? doc.outputs : [];
    outputs.forEach((out: any, i: number) => {
      if (out && typeof out === 'object' && 'pages' in out && out.pages !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['outputs', i, 'pages'],
          message: 'pages are only supported on image-mode outputs',
        });
      }
    });
  }) as unknown as T;

const { strict: VideoDocStrictSchemaBase, lenient: VideoDocLenientSchemaBase } = dualObject(
  {
    ...videoDocCommon,
    outputs: z.array(StrictVideoOutputSchema).min(1).max(MAX_OUTPUTS),
    attribution: StrictDesignerAttributionSchema.optional(),
    symbols: z.array(symbolDefinitionShape(StrictDesignerElementSchema)).max(200).optional(),
    characterReferences: z.array(StrictCharacterReferenceSchema).max(3).optional(),
  },
  {
    ...videoDocCommon,
    outputs: z.array(LenientVideoOutputSchema).min(1).max(MAX_OUTPUTS),
    attribution: LenientDesignerAttributionSchema.optional(),
    symbols: z.array(symbolDefinitionShape(LenientDesignerElementSchema)).max(200).optional(),
    characterReferences: z.array(LenientCharacterReferenceSchema).max(3).optional(),
  }
);

const VideoDocStrictSchema = rejectVideoPages(VideoDocStrictSchemaBase);
const VideoDocLenientSchema = rejectVideoPages(VideoDocLenientSchemaBase);

export { StrictTextRunSchema, LenientTextRunSchema };
export { StrictDesignerTextShadowSchema, LenientDesignerTextShadowSchema };
export { StrictDesignerTextStrokeSchema, LenientDesignerTextStrokeSchema };
export { StrictDesignerCropSchema, LenientDesignerCropSchema };
export { StrictDesignerMaskSchema, LenientDesignerMaskSchema };
export { StrictDesignerGradientStopSchema, LenientDesignerGradientStopSchema };
export { StrictDesignerGradientSchema, LenientDesignerGradientSchema };
export { StrictDesignerBackgroundSchema, LenientDesignerBackgroundSchema };
export { StrictDesignerElementSchema, LenientDesignerElementSchema };
export { StrictStickerFrameSchema, LenientStickerFrameSchema };
export { StrictCaptionWordSchema, LenientCaptionWordSchema };
export { VideoTextExtrusionSchema };
export { StrictTransitionSchema, LenientTransitionSchema };
export { StrictVideoMarkerSchema, LenientVideoMarkerSchema };
export { StrictKeyframeSchema, LenientKeyframeSchema };
export { StrictSpeedCurvePointSchema, LenientSpeedCurvePointSchema };
export { StrictVideoClipSchema, LenientVideoClipSchema };
export { StrictVideoTrackSchema, LenientVideoTrackSchema };
export { StrictVideoOutputSchema, LenientVideoOutputSchema };
export { StrictDesignerOutputSchema, LenientDesignerOutputSchema };
export { StrictDesignerPageContentSchema, LenientDesignerPageContentSchema };
export { StrictDesignerAttributionSchema, LenientDesignerAttributionSchema };
export { ImageDocStrictSchema, ImageDocLenientSchema };
export { VideoDocStrictSchema, VideoDocLenientSchema };

/**
 * Explicitly annotated because the inferred union type is now large enough that
 * TypeScript refuses to serialize it into the emitted `.d.ts` (TS7056) — the
 * v4 layer fields pushed it over. `z.ZodType<DesignerDoc, …>` is also a better
 * public contract than the inferred shape: as the note at the top of this file
 * explains, `z.infer` marks every field optional under this repo's
 * `strictNullChecks: false`, so callers were already relying on the explicit
 * interfaces rather than the inferred ones.
 *
 * The runtime schemas are unchanged; only their declared type is pinned.
 */
export const DesignerDocStrictSchema: z.ZodType<DesignerDoc, unknown> =
  z.discriminatedUnion('mode', [
    ImageDocStrictSchema,
    VideoDocStrictSchema,
  ]) as unknown as z.ZodType<DesignerDoc, unknown>;

export const DesignerDocLenientSchema: z.ZodType<DesignerDoc, unknown> =
  z.discriminatedUnion('mode', [
    ImageDocLenientSchema,
    VideoDocLenientSchema,
  ]) as unknown as z.ZodType<DesignerDoc, unknown>;

