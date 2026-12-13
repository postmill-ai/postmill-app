/**
 * The Designer tool palette — the single registry for all tools, mirroring the
 * role `actions.ts` plays for the menu bar and ⌘K palette. The rail, the flyout
 * menus, the options bar and the keyboard resolver all read from here; nothing
 * else should hard-code a tool id.
 *
 * Legacy groups preserve their shortcut letters and Shift-cycling. A separate
 * eight-slot visual registry controls the rail and mobile sheet; both share the
 * same tool objects and last-used store action.
 */

import type { FC } from 'react';
import type { IconProps } from '@postmill-ai/frontend/components/ui/icons';
import * as I from '@postmill-ai/frontend/components/ui/icons/designer-tools';

/** Which document modes a tool can be used in. Video mode has its own bindings. */
export type ToolMode = 'image';

export interface DesignerTool {
  id: string;
  /** Legacy shortcut group; visual rail membership is defined separately. */
  group: string;
  label: string;
  /** English fallback for the tooltip; translated via useT at the call site. */
  labelKey: string;
  hint: string;
  hintKey: string;
  /** Glyph shown in the rail slot and the flyout row. */
  icon: FC<IconProps>;
  /** CSS cursor used while this tool is active over the canvas. */
  cursor: string;
  /** Requires a raster layer (or creates one on first stroke). */
  requiresRaster?: boolean;
  /** Hidden unless the org has an active AI provider. */
  requiresAi?: boolean;
  /** Not yet implemented — rendered disabled in the flyout. */
  pending?: boolean;
}

export interface DesignerToolGroup {
  id: string;
  /** Bare-letter shortcut; Shift+letter cycles the group. */
  shortcut: string;
  tools: DesignerTool[];
}

export interface DesignerRailGroup {
  id: string;
  tools: DesignerTool[];
}

const TOOL_HINTS: Record<string, string> = {
  move: 'Drag layers to position them.',
  artboard: 'Drag to create an artboard.',
  'type-horizontal': 'Click the canvas to place horizontal text.',
  'type-vertical': 'Click the canvas to place vertical text.',
  'shape-rect': 'Drag to draw a rectangle.',
  'shape-ellipse': 'Drag to draw an ellipse.',
  'shape-triangle': 'Drag to draw a triangle.',
  'shape-polygon': 'Drag to draw a polygon; set sides in Options.',
  'shape-star': 'Drag to draw a star; set points in Options.',
  'shape-line': 'Drag to draw a line.',
  'shape-custom': 'Drag to place the SVG path entered in Options.',
  pen: 'Click to add anchors; drag to shape curves.',
  'pen-freeform': 'Drag to draw a freeform path.',
  'pen-curvature': 'Click to add smooth curve points.',
  'pen-add-anchor': 'Click a path segment to add an anchor.',
  'pen-delete-anchor': 'Click an anchor to remove it.',
  'pen-convert-point': 'Click or drag an anchor to change its curve.',
  crop: 'Drag the crop handles, then choose Done or Cancel.',
  'crop-perspective': 'Perspective Crop is not available yet.',
  'marquee-rect': 'Drag from grey canvas space to select pixels in a rectangle.',
  'marquee-ellipse': 'Drag from grey canvas space to select pixels in an ellipse.',
  'marquee-row': 'Drag from grey canvas space to select a single pixel row.',
  'marquee-column': 'Drag from grey canvas space to select a single pixel column.',
  'lasso-polygonal': 'Click points around pixels; close the shape to select them.',
  'lasso-magnetic': 'Drag around an edge to snap the selection to it.',
  'lasso-free': 'Drag freehand around pixels to select them.',
  'lasso-brush': 'Paint over pixels to include them in the selection.',
  'object-select': 'Click an image to create an AI object mask.',
  'quick-select': 'Drag over an image to select similar pixels.',
  brush: 'Drag to paint soft brush strokes on a raster layer.',
  pencil: 'Drag to paint hard-edged strokes on a raster layer.',
  eraser: 'Drag to erase pixels from a raster layer.',
  gradient: 'Choose colors and stops, then drag across a supported layer.',
  'paint-bucket': 'Click a raster area to fill similar colors.',
  'clone-stamp': 'Alt-click a source, then paint to clone it.',
  blur: 'Drag over a raster layer to soften pixels.',
  sharpen: 'Drag over a raster layer to sharpen pixels.',
  smudge: 'Drag across a raster layer to smear pixels.',
  dodge: 'Paint over a raster layer to lighten pixels.',
  burn: 'Paint over a raster layer to darken pixels.',
  sponge: 'Paint over a raster layer to change saturation.',
  'path-select': 'Click a path to select or move the whole path.',
  'direct-select': 'Click a path anchor to edit that point.',
  hand: 'Drag to pan the canvas.',
  'rotate-view': 'Drag to rotate the canvas view.',
};

const tool = (
  id: string,
  group: string,
  label: string,
  labelKey: string,
  icon: FC<IconProps>,
  cursor: string,
  extra: Partial<DesignerTool> = {}
): DesignerTool => ({
  id,
  group,
  label,
  labelKey,
  hint: TOOL_HINTS[id],
  hintKey: `tool_hint_${id.replaceAll('-', '_')}`,
  icon,
  cursor,
  ...extra,
});

/**
 * The 16 legacy shortcut groups. The first available tool of each group is its
 * default; visual rail order and membership live in RAIL_GROUPS below.
 * Every id, shortcut and label remains unchanged.
 *
 * Pruned deliberately (agreed with the product owner): Slice and Slice Select
 * (1990s HTML-table export, nothing here consumes slices), both Type Mask tools
 * (superseded by a clipped text layer), and Mixer Brush / Pattern Stamp /
 * Color Replacement (wet-media simulation and a pattern library we don't have).
 */
export const TOOL_GROUPS: DesignerToolGroup[] = [
  {
    id: 'move',
    shortcut: 'v',
    tools: [
      tool('move', 'move', 'Move', 'tool_move', I.MoveToolIcon, 'default'),
      tool('artboard', 'move', 'Artboard', 'tool_artboard', I.ArtboardToolIcon, 'default'),
    ],
  },
  {
    id: 'type',
    shortcut: 't',
    tools: [
      tool('type-horizontal', 'type', 'Horizontal Type', 'tool_type_horizontal', I.TypeHorizontalIcon, 'text'),
      tool('type-vertical', 'type', 'Vertical Type', 'tool_type_vertical', I.TypeVerticalIcon, 'text'),
    ],
  },
  {
    id: 'shape',
    shortcut: 'u',
    tools: [
      tool('shape-rect', 'shape', 'Rectangle', 'tool_shape_rect', I.ShapeRectIcon, 'crosshair'),
      tool('shape-ellipse', 'shape', 'Ellipse', 'tool_shape_ellipse', I.ShapeEllipseIcon, 'crosshair'),
      tool('shape-triangle', 'shape', 'Triangle', 'tool_shape_triangle', I.ShapeTriangleIcon, 'crosshair'),
      tool('shape-polygon', 'shape', 'Polygon', 'tool_shape_polygon', I.ShapePolygonIcon, 'crosshair'),
      tool('shape-star', 'shape', 'Star', 'tool_shape_star', I.ShapeStarIcon, 'crosshair'),
      tool('shape-line', 'shape', 'Line', 'tool_shape_line', I.ShapeLineIcon, 'crosshair'),
      tool('shape-custom', 'shape', 'Custom Shape', 'tool_shape_custom', I.ShapeCustomIcon, 'crosshair'),
    ],
  },
  {
    id: 'pen',
    shortcut: 'p',
    tools: [
      tool('pen', 'pen', 'Pen', 'tool_pen', I.PenToolIcon, 'crosshair'),
      tool('pen-freeform', 'pen', 'Freeform Pen', 'tool_pen_freeform', I.PenFreeformIcon, 'crosshair'),
      tool('pen-curvature', 'pen', 'Curvature Pen', 'tool_pen_curvature', I.PenCurvatureIcon, 'crosshair'),
      tool('pen-add-anchor', 'pen', 'Add Anchor Point', 'tool_pen_add_anchor', I.PenAddAnchorIcon, 'crosshair'),
      tool('pen-delete-anchor', 'pen', 'Delete Anchor Point', 'tool_pen_delete_anchor', I.PenDeleteAnchorIcon, 'crosshair'),
      tool('pen-convert-point', 'pen', 'Convert Point', 'tool_pen_convert_point', I.PenConvertPointIcon, 'crosshair'),
    ],
  },
  {
    id: 'crop',
    shortcut: 'c',
    tools: [
      tool('crop', 'crop', 'Crop', 'tool_crop', I.CropToolIcon, 'crosshair'),
      tool('crop-perspective', 'crop', 'Perspective Crop', 'tool_crop_perspective', I.CropPerspectiveIcon, 'crosshair', { pending: true }),
    ],
  },
  {
    id: 'marquee',
    shortcut: 'm',
    tools: [
      tool('marquee-rect', 'marquee', 'Rectangular Marquee', 'tool_marquee_rect', I.MarqueeRectIcon, 'crosshair'),
      tool('marquee-ellipse', 'marquee', 'Elliptical Marquee', 'tool_marquee_ellipse', I.MarqueeEllipseIcon, 'crosshair'),
      tool('marquee-row', 'marquee', 'Single Row Marquee', 'tool_marquee_row', I.MarqueeRowIcon, 'crosshair'),
      tool('marquee-column', 'marquee', 'Single Column Marquee', 'tool_marquee_column', I.MarqueeColumnIcon, 'crosshair'),
    ],
  },
  {
    id: 'lasso',
    shortcut: 'l',
    tools: [
      tool('lasso-polygonal', 'lasso', 'Polygonal Lasso', 'tool_lasso_polygonal', I.LassoPolygonalIcon, 'crosshair'),
      tool('lasso-magnetic', 'lasso', 'Magnetic Lasso', 'tool_lasso_magnetic', I.LassoMagneticIcon, 'crosshair'),
      tool('lasso-free', 'lasso', 'Lasso', 'tool_lasso_free', I.LassoFreeIcon, 'crosshair'),
      tool('lasso-brush', 'lasso', 'Selection Brush', 'tool_lasso_brush', I.LassoBrushIcon, 'crosshair'),
    ],
  },
  {
    id: 'select-object',
    shortcut: 'w',
    tools: [
      tool('object-select', 'select-object', 'Object Selection', 'tool_object_select', I.ObjectSelectIcon, 'crosshair', {
        requiresAi: true,
      }),
      tool('quick-select', 'select-object', 'Quick Selection', 'tool_quick_select', I.QuickSelectIcon, 'crosshair'),
    ],
  },
  {
    id: 'brush',
    shortcut: 'b',
    tools: [
      tool('brush', 'brush', 'Brush', 'tool_brush', I.BrushToolIcon, 'crosshair', { requiresRaster: true }),
      tool('pencil', 'brush', 'Pencil', 'tool_pencil', I.PencilToolIcon, 'crosshair', { requiresRaster: true }),
    ],
  },
  {
    id: 'eraser',
    shortcut: 'e',
    tools: [
      tool('eraser', 'eraser', 'Eraser', 'tool_eraser', I.EraserToolIcon, 'crosshair', { requiresRaster: true }),
    ],
  },
  {
    id: 'gradient',
    shortcut: 'g',
    tools: [
      tool('gradient', 'gradient', 'Gradient', 'tool_gradient', I.GradientToolIcon, 'crosshair'),
      tool('paint-bucket', 'gradient', 'Paint Bucket', 'tool_paint_bucket', I.PaintBucketIcon, 'crosshair', {
        requiresRaster: true,
      }),
    ],
  },
  {
    id: 'stamp',
    shortcut: 's',
    tools: [
      tool('clone-stamp', 'stamp', 'Clone Stamp', 'tool_clone_stamp', I.CloneStampIcon, 'crosshair', {
        requiresRaster: true,
      }),
    ],
  },
  {
    id: 'blur',
    shortcut: 'r',
    tools: [
      tool('blur', 'blur', 'Blur', 'tool_blur', I.BlurToolIcon, 'crosshair', { requiresRaster: true }),
      tool('sharpen', 'blur', 'Sharpen', 'tool_sharpen', I.SharpenToolIcon, 'crosshair', { requiresRaster: true }),
      tool('smudge', 'blur', 'Smudge', 'tool_smudge', I.SmudgeToolIcon, 'crosshair', { requiresRaster: true }),
    ],
  },
  {
    id: 'dodge',
    shortcut: 'o',
    tools: [
      tool('dodge', 'dodge', 'Dodge', 'tool_dodge', I.DodgeToolIcon, 'crosshair', { requiresRaster: true }),
      tool('burn', 'dodge', 'Burn', 'tool_burn', I.BurnToolIcon, 'crosshair', { requiresRaster: true }),
      tool('sponge', 'dodge', 'Sponge', 'tool_sponge', I.SpongeToolIcon, 'crosshair', { requiresRaster: true }),
    ],
  },
  {
    id: 'path-select',
    shortcut: 'a',
    tools: [
      tool('path-select', 'path-select', 'Path Selection', 'tool_path_select', I.PathSelectIcon, 'default'),
      tool('direct-select', 'path-select', 'Direct Selection', 'tool_direct_select', I.DirectSelectIcon, 'default'),
    ],
  },
  {
    id: 'hand',
    shortcut: 'h',
    tools: [
      tool('hand', 'hand', 'Hand', 'tool_hand', I.HandToolIcon, 'grab'),
      tool('rotate-view', 'hand', 'Rotate View', 'tool_rotate_view', I.RotateViewIcon, 'grab'),
    ],
  },
];

/** The tool selected on a fresh editor. */
export const DEFAULT_TOOL_ID = 'move';

const ALL_TOOLS: DesignerTool[] = TOOL_GROUPS.flatMap((g) => g.tools);

const TOOL_BY_ID = new Map(ALL_TOOLS.map((t) => [t.id, t]));
const GROUP_BY_ID = new Map(TOOL_GROUPS.map((g) => [g.id, g]));

export const allTools = (): DesignerTool[] => ALL_TOOLS;

export const getTool = (id: string): DesignerTool | undefined => TOOL_BY_ID.get(id);

export const getGroup = (id: string): DesignerToolGroup | undefined => GROUP_BY_ID.get(id);

/** Storage key for a rail group's last-used tool, namespaced so it never
 * collides with a legacy shortcut group id. */
export const railMemoryKey = (railGroupId: string) => `rail:${railGroupId}`;

const railGroup = (id: string, toolIds: string[]): DesignerRailGroup => ({
  id,
  tools: toolIds.map((toolId) => TOOL_BY_ID.get(toolId)!),
});

export const RAIL_GROUPS: DesignerRailGroup[] = [
  railGroup('move', ['move', 'artboard', 'path-select', 'direct-select']),
  // Crop shares the Select flyout so it stays reachable on mobile (where the
  // selection toolbar is hidden) while KAN-22 keeps it off the top-level rail.
  railGroup('select', [
    'marquee-rect', 'marquee-ellipse', 'marquee-row', 'marquee-column',
    'lasso-polygonal', 'lasso-magnetic', 'lasso-free', 'lasso-brush',
    'object-select', 'quick-select', 'crop', 'crop-perspective',
  ]),
  railGroup('type', ['type-horizontal', 'type-vertical']),
  railGroup('shape', ['shape-rect', 'shape-ellipse', 'shape-triangle', 'shape-polygon', 'shape-star', 'shape-line', 'shape-custom']),
  railGroup('pen', ['pen', 'pen-freeform', 'pen-curvature', 'pen-add-anchor', 'pen-delete-anchor', 'pen-convert-point']),
  railGroup('paint', ['brush', 'pencil', 'eraser', 'paint-bucket']),
  railGroup('retouch', ['blur', 'sharpen', 'smudge', 'dodge', 'burn', 'sponge', 'clone-stamp']),
  railGroup('hand', ['hand', 'rotate-view']),
];

export const railGroupOfTool = (toolId: string): DesignerRailGroup | undefined =>
  RAIL_GROUPS.find((group) => group.tools.some((tool) => tool.id === toolId));

/** The legacy shortcut group a tool belongs to, or undefined for an unknown id. */
export const groupOfTool = (toolId: string): DesignerToolGroup | undefined => {
  const t = TOOL_BY_ID.get(toolId);
  return t ? GROUP_BY_ID.get(t.group) : undefined;
};

/**
 * Resolve a keystroke to the tool that should become active.
 *
 * A bare letter selects the group's last-used tool (falling back to its first);
 * Shift+letter advances to the next tool in the group, wrapping — Photoshop's
 * cycling behaviour. Returns null when the key isn't a tool shortcut.
 *
 * AI-only tools (requiresAi) are skipped when the org has no active AI
 * provider — the same gate the rail and mobile sheet apply, so a shortcut can
 * never activate a tool the UI hides.
 */
export const resolveToolShortcut = (
  key: string,
  shiftKey: boolean,
  activeToolId: string,
  lastToolPerGroup: Record<string, string>,
  aiAvailable = true
): string | null => {
  const letter = key.toLowerCase();
  const group = TOOL_GROUPS.find((g) => g.shortcut === letter);
  if (!group) return null;

  const tools = group.tools.filter((tool) => !tool.pending && (!tool.requiresAi || aiAvailable));
  if (!tools.length) return null;

  if (!shiftKey) {
    const remembered = lastToolPerGroup[group.id];
    const valid = remembered && tools.some((t) => t.id === remembered);
    return valid ? remembered : tools[0].id;
  }

  // Shift cycles. If the group isn't already active, start from its first tool
  // rather than jumping into the middle of it.
  const currentIndex = tools.findIndex((t) => t.id === activeToolId);
  if (currentIndex === -1) return tools[0].id;
  return tools[(currentIndex + 1) % tools.length].id;
};
