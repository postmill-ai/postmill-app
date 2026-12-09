/**
 * Canonical bounds for the DesignerDoc contract. Kept dependency-free so both
 * the frontend and the backend can import it without pulling in zod or UI code.
 */

/** Maximum number of outputs (pages) in any document. */
export const MAX_OUTPUTS = 30;

/** Maximum elements per image output. */
export const MAX_ELEMENTS_PER_OUTPUT = 500;

/** Maximum video tracks per video output. */
export const MAX_TRACKS = 40;

/** Maximum clips per video track. */
export const MAX_CLIPS_PER_TRACK = 500;

/** Maximum CSS filter tokens per element or clip. */
export const MAX_FILTERS_PER_ELEMENT = 16;

/**
 * Current DesignerDoc schema version.
 *
 * Lives here rather than in `designer-doc.migrate` so the schema can bound
 * `version` by it without importing the migration module, which imports the
 * schema's types back — a cycle.
 *
 * v3 added the `path` (Pen tools) and `raster` (paint tools) element types and
 * the `triangle`/`polygon` shapes — all additive, so v2 documents needed no
 * rewrite.
 *
 * v6 adds `symbol` instances plus reusable definitions on the doc, and `slot`
 * markers for template placeholders. Additive: v5 documents keep validating.
 *
 * v7 adds `texture` (procedural grain/paper overlays) on output backgrounds.
 * Additive: v6 documents keep validating.
 *
 * v8 adds optional `pages` on image outputs — ordered slides WITHIN one
 * output, where `output.children` remains page 1 and `pages[0..n]` are the
 * additional pages. Additive: v7 documents keep validating. Pages are
 * image-mode only; video outputs reject the field.
 *
 * v9 adds optional `fillGradient` and `align` on video clips. Additive: v8
 * documents keep validating without a rewrite.
 *
 * v4 adds Photoshop-parity layers: `group`/`fill`/`adjustment` element types,
 * `parentId`, blend modes and layer styles. Also additive — no rewrite.
 *
 * v5 adds shape clips to video documents (a `shape` track type plus the shape
 * geometry fields on `VideoClip`), so the tool palette's shape tools work on a
 * timeline as well as an artboard. Additive again — no rewrite.
 *
 * `parentId` and `groupId` are deliberately SEPARATE concepts and both stay:
 *   - `groupId` is the cross-format reflow move-unit ("these travel together
 *     when the design is re-fitted to another format"). Reflow and the AI
 *     composer depend on it in ~40 places.
 *   - `parentId` is the Photoshop layer group ("these live in a folder and
 *     composite as one").
 * Auto-converting one into the other would both destabilise reflow and bury
 * every AI-generated design under dozens of folders it never asked for. When a
 * user makes a layer group we set both, so a folder also reflows as a unit.
 */
// v11 adds optional painted mask fields to still-image video clips.
// v12 adds 3D extrusion layer styles and text-clip extrusion.
// v13 adds editable QR settings to image elements and still-image clips.
// v14 adds optional textStroke to video text/caption clips.
// v15 adds optional timestamped canvas-space motionPath data to video clips.
// v16 adds optional loop metadata to preset-tagged emphasis keyframes.
// v17 adds non-rendered product-scene identity used to replace generated backgrounds safely.
// v18 adds optional horizontal/vertical text orientation to static text and video clips.
export const DESIGNER_DOC_VERSION = 18;

/**
 * Maximum pages per image output, INCLUDING page 1 (`output.children` itself).
 * `output.pages` therefore holds at most MAX_PAGES_PER_OUTPUT - 1 entries.
 * Pages exist only on image outputs — video outputs reject the field.
 */
export const MAX_PAGES_PER_OUTPUT = 20;

/** Maximum text length on a text element. */
export const MAX_TEXT_LEN = 20000;

/** Maximum font family length on an element, clip, mask, or rich-text run. */
export const MAX_FONT_FAMILY_LEN = 200;

/** Maximum solid-color string length on an element or rich-text run. */
export const MAX_COLOR_LEN = 64;

/** Maximum styled runs on one text element. */
export const MAX_RICH_TEXT_RUNS = 1000;

/**
 * Maximum length of an element/clip `src` holding a remote http(s) URL.
 */
export const MAX_SRC_LEN = 2048;

/**
 * Maximum length of an inline `src` (data: URL or raw SVG markup on icon
 * elements). An Iconify icon's markup is a few KB, so the shared URL cap used
 * to reject every save of a design carrying a complex icon.
 */
export const MAX_INLINE_SRC_LEN = 262144;

/** Maximum recorded/editable points on one clip's motion path. */
export const MAX_MOTION_PATH_POINTS = 200;

/**
 * Maximum bezier nodes on a `path` element. Generous for hand-drawn Pen work
 * (the Freeform Pen simplifies its trail before storing), while still bounding
 * how much geometry one element can force the renderer to trace.
 */
export const MAX_PATH_NODES = 2000;

/**
 * Maximum group nesting the server renderer composites separately.
 *
 * Every group level costs one page-size offscreen canvas, so an arbitrarily
 * deep `parentId` chain — trivial to author, since each Group Layers wraps the
 * previous group — would hold that many buffers at once and exhaust the render
 * process. Past this depth members draw straight into their parent instead;
 * real documents nest two or three deep.
 */
export const MAX_GROUP_RENDER_DEPTH = 16;

/**
 * Maximum symbol nesting depth `expandSymbols` recurses into.
 *
 * Mirrors MAX_GROUP_RENDER_DEPTH: a definition may instance another definition,
 * so depth is user-controlled and must be bounded independently of the cycle
 * guard (which only stops a definition containing ITSELF).
 */
export const MAX_SYMBOL_EXPANSION_DEPTH = 16;

/**
 * Maximum elements one `expandSymbols` call may emit in total.
 *
 * The cycle guard stops a symbol containing itself, but not multiplicative
 * nesting — definitions instancing definitions turn a handful of authored
 * elements into an exponential count (200 defs × 500 children → 10^8+), which
 * exhausts the render process long before the schema's per-output cap is ever
 * consulted. A multiple of MAX_ELEMENTS_PER_OUTPUT leaves generous headroom for
 * real template work; instances past the budget are dropped, not drawn.
 */
export const MAX_SYMBOL_EXPANSION_TOTAL = MAX_ELEMENTS_PER_OUTPUT * 10;

/**
 * Maximum layer styles (effects) on one layer. Photoshop allows one of each of
 * its ten effect types plus multiples of a few; this bounds how much offscreen
 * compositing a single element can force per render.
 */
export const MAX_LAYER_STYLES = 24;

/**
 * Maximum entries in a layer's non-destructive filter stack. Every entry is
 * re-run on the client whenever any of them changes, so this bounds how long a
 * single slider drag can take to re-bake.
 */
export const MAX_SMART_FILTERS = 16;

/**
 * Maximum logical single dimension (width/height) for an output or element.
 * This is the authoring/design-time ceiling.
 */
export const MAX_DIMENSION = 16384;

/**
 * Maximum rendered canvas dimension in pixels. The renderer multiplies logical
 * size by `pixelRatio` (up to 4x), so the rendered surface is clamped to this
 * value to stay within the node-canvas/Cairo single-surface limit (~32767).
 */
export const MAX_CANVAS_DIMENSION = 16384;

/** Maximum font size in px. */
export const MAX_FONT_SIZE = 2000;

/**
 * Maximum video duration in milliseconds (must equal MAX_DURATION_MS in
 * design-render/video-render.service.ts — the designer-doc drift spec enforces the
 * lockstep). The frontend clamps timeline edits against this same constant.
 */
export const MAX_VIDEO_DURATION_MS = 180_000;

/** Maximum ops in a single `applyOps` request. */
export const MAX_OPS_PER_REQUEST = 200;
