import diff from 'fast-diff';
import type {
  DesignerDoc,
  DesignerElement,
  DesignerOutput,
  SymbolOverrides,
  TextRun,
  VideoClip,
  VideoOutput,
} from './designer-doc.schema';
import { scalePx, scaleRichTextRunFontSize, typeScaleRatio } from './reflow';
import { scalePathNodes } from './path-geometry';
import { isOutputFrozen } from './output-freeze';

// Geometry is per-format and never propagates; everything else (style/content)
// syncs to same-originId copies in the other outputs.
export const GEOMETRY_KEYS = new Set([
  'x',
  'y',
  'width',
  'height',
  'rotation',
  'fitMode',
  'focalPoint',
  'crop',
  'anchor',
]);

const sharedUpdates = (
  updates: Partial<DesignerElement>
): Partial<DesignerElement> => {
  const out: Partial<DesignerElement> = {};
  for (const k of Object.keys(updates) as Array<keyof DesignerElement>) {
    if (!GEOMETRY_KEYS.has(k)) {
      (out as any)[k] = (updates as any)[k];
    }
  }
  return out;
};

const isImageOutput = (
  out: DesignerOutput | VideoOutput
): out is DesignerOutput => 'children' in out;

export const outputsLinkedForInsertion = (source: DesignerOutput, target: DesignerOutput) => {
  const sourceGroup = source.contentLinkGroup;
  const targetGroup = target.contentLinkGroup;
  if (sourceGroup && targetGroup) return sourceGroup === targetGroup;
  const sourceOrigins = new Set(
    source.children.filter((el) => el.originId).map((el) => el.originId as string)
  );
  const sharedOrigin = target.children.some(
    (el) => el.originId && sourceOrigins.has(el.originId)
  );
  return sharedOrigin || (
    !sourceGroup && !targetGroup && (source.children.length === 0 || target.children.length === 0)
  );
};

/**
 * Apply one element patch, MERGING `symbolOverrides` per definition-child id
 * instead of replacing the map: overrides are keyed by the child INSIDE the
 * symbol (`plate`/`label`), so a linked text edit written from the primary
 * would otherwise clobber a fill override the sibling instance already
 * carried. Overrides carry no fontSize, so `scaledForOutput` passes them
 * through untouched.
 */
const applyPatch = (
  el: DesignerElement,
  updates: Partial<DesignerElement>
): DesignerElement => {
  const mediaUpdates = updates.src !== undefined && updates.qr === undefined
    ? { ...updates, qr: undefined }
    : updates;
  const patched = resizePathNodes(el, mediaUpdates);
  if (!updates.symbolOverrides || !el.symbolOverrides) {
    return { ...el, ...patched };
  }
  const merged: SymbolOverrides = { ...el.symbolOverrides };
  for (const [childId, content] of Object.entries(updates.symbolOverrides)) {
    merged[childId] = { ...merged[childId], ...content };
  }
  return { ...el, ...patched, symbolOverrides: merged };
};

/**
 * Keep a path's geometry with its box.
 *
 * A path stores bezier nodes in element-local coordinates, so resizing the
 * element only moved the selection box — the curve carried on at whatever size
 * it was drawn. It looked convincing on the canvas because Konva cannot compute
 * real bounds for a custom `sceneFunc` and reports the declared width/height
 * instead, so only the export showed the truth.
 */
const resizePathNodes = (
  el: DesignerElement,
  updates: Partial<DesignerElement>
): Partial<DesignerElement> => {
  if (el.type !== 'path' || (!el.nodes?.length && !el.subpaths?.length)) return updates;
  const nextW = updates.width ?? el.width;
  const nextH = updates.height ?? el.height;
  if (nextW === el.width && nextH === el.height) return updates;
  if (!(el.width > 0) || !(el.height > 0) || !(nextW > 0) || !(nextH > 0)) return updates;
  if (updates.nodes || updates.subpaths) return updates;
  return {
    ...updates,
    nodes: el.nodes ? scalePathNodes(el.nodes, nextW / el.width, nextH / el.height) : undefined,
    subpaths: el.subpaths?.map((nodes) =>
      scalePathNodes(nodes, nextW / el.width, nextH / el.height)
    ),
  };
};

interface RichTextRange {
  run: TextRun;
  start: number;
  end: number;
}

const richTextRanges = (runs: TextRun[] | undefined): RichTextRange[] => {
  let offset = 0;
  return (runs ?? []).map((run) => {
    const start = offset;
    offset += run.text.length;
    return { run, start, end: offset };
  });
};

interface TextRangeLink {
  previousStart: number;
  previousEnd: number;
  nextStart: number;
  nextEnd: number;
  equal: boolean;
}

const MAX_TEXT_DIFF_LENGTH = 2000;

const textEditRangeMapper = (
  previousText: string | undefined,
  nextText: string | undefined
) => {
  if (previousText === undefined || nextText === undefined || previousText === nextText) {
    return (start: number, end: number) => [{ start, end }];
  }
  if (Math.max(previousText.length, nextText.length) > MAX_TEXT_DIFF_LENGTH) {
    return (): { start: number; end: number }[] => [];
  }

  const operations = diff(previousText, nextText);
  const links: TextRangeLink[] = [];
  let previousOffset = 0;
  let nextOffset = 0;
  let index = 0;

  while (index < operations.length) {
    const [operation, text] = operations[index];
    if (operation === 0) {
      if (text.length > 0) {
        links.push({
          previousStart: previousOffset,
          previousEnd: previousOffset + text.length,
          nextStart: nextOffset,
          nextEnd: nextOffset + text.length,
          equal: true,
        });
      }
      previousOffset += text.length;
      nextOffset += text.length;
      index += 1;
      continue;
    }

    const previousStart = previousOffset;
    const nextStart = nextOffset;
    while (index < operations.length && operations[index][0] !== 0) {
      const [changeOperation, changeText] = operations[index];
      if (changeOperation === -1) previousOffset += changeText.length;
      else nextOffset += changeText.length;
      index += 1;
    }
    if (previousOffset > previousStart && nextOffset > nextStart) {
      links.push({
        previousStart,
        previousEnd: previousOffset,
        nextStart,
        nextEnd: nextOffset,
        equal: false,
      });
    }
  }

  return (start: number, end: number) => {
    const ranges: { start: number; end: number }[] = [];
    for (const link of links) {
      const overlapStart = Math.max(start, link.nextStart);
      const overlapEnd = Math.min(end, link.nextEnd);
      if (overlapStart >= overlapEnd) continue;
      if (!link.equal) {
        ranges.push({ start: link.previousStart, end: link.previousEnd });
        continue;
      }
      ranges.push({
        start: link.previousStart + overlapStart - link.nextStart,
        end: link.previousStart + overlapEnd - link.nextStart,
      });
    }
    return ranges;
  };
};

/**
 * Non-geometry updates propagate raw — except `fontSize`, explicit rich-text
 * run sizes, the auto-fit minima and `textStroke.width`: px values authored
 * against one canvas are wrong on another, so linked copies get them re-fit
 * through the shared aspect-aware basis (`typeScaleRatio`, the same rule as
 * smartReflow and the conductor's variant re-fit), with font size floored at
 * 10px. Rich runs keep their authored size when it is already below that floor.
 * Unchanged runs are matched by character range through multi-hunk text edits,
 * splits and merges, retaining the target's existing size rather than
 * round-tripping through a scale. Changed texts over the diff budget use fresh
 * scaling to bound editor work. The old
 * `min(scaleX, scaleY)` here silently re-imposed short-edge typography on
 * every linked edit — undoing the per-format type of every wider output.
 */
const scaledForOutput = (
  shared: Partial<DesignerElement>,
  source: { width: number; height: number },
  target: { width: number; height: number },
  sourceElement?: DesignerElement,
  targetElement?: DesignerElement
): Partial<DesignerElement> => {
  const hasFontSize = typeof shared.fontSize === 'number' && Number.isFinite(shared.fontSize);
  const hasFitMinimum =
    typeof shared.autoFitMinFontSize === 'number' &&
    Number.isFinite(shared.autoFitMinFontSize);
  const hasPreviousFitMinimum =
    typeof shared.autoFitPreviousMinFontSize === 'number' &&
    Number.isFinite(shared.autoFitPreviousMinFontSize);
  if (
    !hasFontSize &&
    !hasFitMinimum &&
    !hasPreviousFitMinimum &&
    !shared.textStroke &&
    !shared.richText
  ) {
    return shared;
  }
  const ratio = typeScaleRatio(source, target);
  const sharedRuns = shared.richText;
  const sourceRanges = richTextRanges(sourceElement?.richText);
  const targetRanges = richTextRanges(targetElement?.richText);
  const mapSourceRange = textEditRangeMapper(
    sourceElement?.text ?? sourceElement?.richText?.map((run) => run.text).join(''),
    shared.text
  );
  const mapTargetRange = textEditRangeMapper(
    targetElement?.text ?? targetElement?.richText?.map((run) => run.text).join(''),
    shared.text
  );
  return {
    ...shared,
    ...(hasFontSize
      ? { fontSize: Math.max(10, Math.round(shared.fontSize! * ratio)) }
      : {}),
    ...(sharedRuns
      ? {
          richText: richTextRanges(sharedRuns).map(({ run, start, end }) => {
            const mappedSourceRanges = mapSourceRange(start, end);
            const mappedTargetRanges = mapTargetRange(start, end);
            const sourceMatches = sourceRanges.filter((range) =>
              mappedSourceRanges.some(
                (mapped) => range.start < mapped.end && range.end > mapped.start
              )
            );
            const targetMatches = targetRanges.filter((range) =>
              mappedTargetRanges.some(
                (mapped) => range.start < mapped.end && range.end > mapped.start
              )
            );
            const unchanged =
              sourceMatches.length > 0 &&
              sourceMatches.every(
                (range) => range.run.fontSize === run.fontSize
              );
            const targetSizes = new Set(
              targetMatches.map((range) => range.run.fontSize)
            );
            if (unchanged && targetSizes.size === 1) {
              const preserved = { ...run };
              const targetSize = targetMatches[0].run.fontSize;
              if (targetSize === undefined) delete preserved.fontSize;
              else preserved.fontSize = targetSize;
              return preserved;
            }
            return run.fontSize === undefined
              ? { ...run }
              : {
                  ...run,
                  fontSize: scaleRichTextRunFontSize(run.fontSize, ratio, 10),
                };
          })
        }
      : {}),
    ...(hasFitMinimum
      ? { autoFitMinFontSize: Math.max(1, Math.round(shared.autoFitMinFontSize! * ratio)) }
      : {}),
    ...(hasPreviousFitMinimum
      ? {
          autoFitPreviousMinFontSize: Math.max(
            1,
            Math.round(shared.autoFitPreviousMinFontSize! * ratio)
          ),
        }
      : {}),
    ...(shared.textStroke
      ? {
          textStroke: {
            ...shared.textStroke,
            width: scalePx(shared.textStroke.width, ratio),
          },
        }
      : {}),
  };
};

/**
 * Apply `updates` to the elements matched by `ids` on the current output, then
 * propagate any non-geometry updates to linked copies (same `originId`) on the
 * other image outputs. When `editFormatOnly` is true the propagation step is
 * skipped, matching the front-end "Edit format only" toggle.
 */
export const applyLinked = (
  doc: DesignerDoc,
  currentOutputIndex: number,
  ids: Set<string> | string[],
  updates: Partial<DesignerElement>,
  editFormatOnly: boolean
): { outputs: (DesignerOutput | VideoOutput)[]; affected: number[] } => {
  const idSet = ids instanceof Set ? ids : new Set(ids);
  const current = doc.outputs[currentOutputIndex] as DesignerOutput;
  const origins = new Set(
    current.children
      .filter((el) => idSet.has(el.id) && el.originId)
      .map((el) => el.originId as string)
  );
  const shared = sharedUpdates(updates);
  const propagate =
    !editFormatOnly && origins.size > 0 && Object.keys(shared).length > 0;
  const affected: number[] = [];

  const outputs = doc.outputs.map((out, i) => {
    if (i === currentOutputIndex) {
      return {
        ...out,
        children: (out as DesignerOutput).children.map((el) =>
          idSet.has(el.id) ? applyPatch(el, updates) : el
        ),
      };
    }
    if (!propagate || !isImageOutput(out) || isOutputFrozen(out)) return out;

    let changed = false;
    const newChildren = (out as DesignerOutput).children.map((el) => {
      if (el.originId && origins.has(el.originId)) {
        changed = true;
        const sourceElement = current.children.find(
          (candidate) => idSet.has(candidate.id) && candidate.originId === el.originId
        );
        const scaled = scaledForOutput(
          shared,
          current,
          out as DesignerOutput,
          sourceElement,
          el
        );
        return applyPatch(el, scaled);
      }
      return el;
    });
    if (changed) affected.push(i);
    return { ...out, children: newChildren };
  });

  return { outputs, affected };
};

// The per-element half of applyLinked (path-node refit + symbolOverrides
// merge), for write paths that patch the current output directly.
export const applyElementPatch = applyPatch;

// ---------------------------------------------------------------------------
// Video variants — originId propagation across VIDEO outputs
// ---------------------------------------------------------------------------

/**
 * Clip keys that never propagate across video variants: per-canvas geometry,
 * and ALL timing — variants share an edit's timing by construction (seeding
 * copies it unchanged), so a later trim on one variant stays local to it.
 */
export const VIDEO_CLIP_LOCAL_KEYS = new Set([
  'id',
  'originId',
  'groupId',
  'x',
  'y',
  'width',
  'height',
  'rotation',
  'crop',
  'focalPoint',
  'fitMode',
  'startMs',
  'endMs',
  'trimInMs',
  'trimOutMs',
  'speed',
  'speedCurve',
  'reverse',
  'freezeAtMs',
  'keyframes',
  'motionPath',
  // Same rule as keyframes: reveal state is timing-anchored animation, not
  // content — a variant keeps its own.
  'textReveal',
  // A split continuation's elapsed caption time is timing-anchored too: copying
  // it to a linked variant would shift that variant's captions.
  'wordsOffsetMs',
  'beats',
]);

const sharedClipUpdates = (
  updates: Partial<VideoClip>
): Partial<VideoClip> => {
  const out: Partial<VideoClip> = {};
  for (const k of Object.keys(updates) as Array<keyof VideoClip>) {
    if (!VIDEO_CLIP_LOCAL_KEYS.has(k)) (out as any)[k] = updates[k];
  }
  return out;
};

const isVideoOutput = (
  out: DesignerOutput | VideoOutput
): out is VideoOutput => 'tracks' in out;

/**
 * Patch one clip on the current output, then propagate the non-geometry,
 * non-timing updates to clips carrying the same `originId` on the OTHER video
 * outputs — the video-variant mirror of `applyLinked`. `fontSize` is re-fit
 * through the same aspect-aware type basis image text uses. With
 * `editFormatOnly` the propagation step is skipped (the "Edit format only"
 * toggle), exactly like the image path.
 */
export const applyLinkedVideoClip = (
  doc: DesignerDoc,
  currentOutputIndex: number,
  trackId: string,
  clipId: string,
  updates: Partial<VideoClip>,
  editFormatOnly: boolean
): { outputs: (DesignerOutput | VideoOutput)[]; affected: number[] } => {
  const current = doc.outputs[currentOutputIndex] as VideoOutput;
  const track = current.tracks.find((t) => t.id === trackId);
  const clip = track?.clips.find((c) => c.id === clipId);
  const originId = clip?.originId;

  const shared = sharedClipUpdates(updates);
  const mediaReplacement = updates.src !== undefined || updates.fileId !== undefined;
  const propagate =
    !editFormatOnly && !!originId && Object.keys(shared).length > 0;
  const affected: number[] = [];

  const outputs = doc.outputs.map((out, i) => {
    if (!isVideoOutput(out)) return out;
    if (i === currentOutputIndex) {
      return {
        ...out,
        tracks: out.tracks.map((t) =>
          t.id !== trackId
            ? t
            : {
                ...t,
                clips: t.clips.map((c) =>
                  c.id === clipId ? ({ ...c, ...updates } as VideoClip) : c
                ),
              }
        ),
      };
    }
    if (!propagate || isOutputFrozen(out)) return out;

    // A px fontSize authored against one canvas is wrong on another — re-fit
    // through the shared type basis, same rule as image-mode linked text.
    const scaled = scaledForOutput(
      shared as Partial<DesignerElement>,
      current,
      out
    ) as Partial<VideoClip>;

    let changed = false;
    // A locked track protects its clips from linked propagation too — only the
    // unlocked tracks of another format are allowed to mirror the edit.
    const tracks = out.tracks.map((t) => t.locked ? t : ({
      ...t,
      clips: t.clips.map((c) => {
        if (c.originId && c.originId === originId) {
          changed = true;
          return {
            ...c,
            ...scaled,
            ...(mediaReplacement ? { crop: undefined, focalPoint: undefined } : {}),
          } as VideoClip;
        }
        return c;
      }),
    }));
    if (changed) affected.push(i);
    return { ...out, tracks };
  });

  return { outputs, affected };
};
