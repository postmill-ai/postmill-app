import { getEnforcedSafeZones } from '@postmill-ai/nestjs-libraries/media/designer-doc/safe-zones';
import { pageBackground, pageChildren, pageName } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { fitRichTextToBox, fitTextToBox, measureLineWidth } from '@postmill-ai/nestjs-libraries/media/designer-doc/fit-text';
import {
  captionPreset,
  captionWordStates,
  WORD_POP_SCALE,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/caption-styles';
import {
  layoutCaptionWords,
  layoutVideoText,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/video-text-layout';
import { projectTextOrientation, textForOrientation } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-orientation';
import {
  consistencyBoxOutsideCanvas,
  findMissingLinkedElements,
  rotatedConsistencyBox,
  type ConsistencyBox,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/format-consistency';
import type {
  DesignerDoc,
  DesignerElement,
  DesignerOutput,
  VideoClip,
  VideoOutput,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { getContrastRatio } from './contrast';
import { measureForElement, measureForRichText } from './measure-text';

export type DesignerPreflightFinding = {
  rule: 'low-contrast' | 'safe-zone' | 'missing-media' | 'text-overflow' | 'text-overlap' | 'missing-elements';
  key: string;
  vars: Record<string, string | number>;
  outputIndex: number;
  pageNumber: number;
  elementId?: string;
  clip?: { trackId: string; clipId: string };
};

export type DesignerPreflightSelection = {
  outputIndex: number;
  pages?: number[];
};

export type DesignerPreflightResult = {
  findings: DesignerPreflightFinding[];
  unassessed: {
    contrast: number;
    text: number;
    geometry: number;
  };
  unassessedItems?: DesignerPreflightFinding[];
};

type Box = ConsistencyBox;

export const rotatedBox = rotatedConsistencyBox;

const intersects = (a: Box, b: Box) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

const targetName = (output: DesignerOutput | VideoOutput, pageNumber: number) =>
  'children' in output ? `${output.name} / ${pageName(output, pageNumber)}` : output.name;

export const analyzeDesignerPreflight = (
  doc: DesignerDoc,
  selection: DesignerPreflightSelection[],
): DesignerPreflightResult => {
  const findings: DesignerPreflightFinding[] = [];
  const unassessed = { contrast: 0, text: 0, geometry: 0 };
  const unassessedItems: DesignerPreflightFinding[] = [];
  const selected = new Map(selection.map((item) => [item.outputIndex, item.pages]));

  const add = (
    rule: DesignerPreflightFinding['rule'],
    key: string,
    vars: DesignerPreflightFinding['vars'],
    outputIndex: number,
    pageNumber: number,
    elementId?: string,
    clip?: DesignerPreflightFinding['clip'],
  ) => findings.push({ rule, key, vars, outputIndex, pageNumber, elementId, clip });
  const unassess = (
    kind: keyof typeof unassessed,
    key: string,
    output: DesignerOutput | VideoOutput,
    outputIndex: number,
    pageNumber: number,
    elementId?: string,
    clip?: DesignerPreflightFinding['clip'],
  ) => {
    unassessed[kind]++;
    unassessedItems.push({
      rule: kind === 'contrast' ? 'low-contrast' : kind === 'text' ? 'text-overflow' : 'safe-zone',
      key,
      vars: { target: targetName(output, pageNumber) },
      outputIndex,
      pageNumber,
      elementId,
      clip,
    });
  };

  const safeZone = (output: DesignerOutput | VideoOutput, box: Box | null, rotation: number | undefined, outputIndex: number, pageNumber: number, elementId?: string, clip?: DesignerPreflightFinding['clip']) => {
    if (!box) {
      unassess('geometry', 'designer_preflight_unassessed_geometry', output, outputIndex, pageNumber, elementId, clip);
      return;
    }
    if (rotation) box = rotatedBox(box, rotation);
    const zones = getEnforcedSafeZones(output.formatId, output.width, output.height);
    const target = targetName(output, pageNumber);
    const titleSafe = zones.find((zone) => zone.kind === 'title-safe');
    if (titleSafe) {
      const unsafe = box.x < titleSafe.x || box.y < titleSafe.y || box.x + box.width > titleSafe.x + titleSafe.width || box.y + box.height > titleSafe.y + titleSafe.height;
      if (unsafe) add('safe-zone', 'designer_preflight_safe_zone', { zone: titleSafe.label, target }, outputIndex, pageNumber, elementId, clip);
    }
    for (const zone of zones) {
      if (zone.kind === 'obstruction' && intersects(box, zone)) {
        add('safe-zone', 'designer_preflight_safe_zone', { zone: zone.label, target }, outputIndex, pageNumber, elementId, clip);
      }
    }
  };

  type TextTarget = {
    box: Box;
    rotation?: number;
    elementId?: string;
    clip?: DesignerPreflightFinding['clip'];
    groupId?: string;
    originId?: string;
    text?: string;
    activeRanges?: Array<[number, number]>;
  };

  const addTextOverlaps = (
    targets: TextTarget[],
    output: DesignerOutput | VideoOutput,
    outputIndex: number,
    pageNumber: number,
  ) => {
    const timeIntersects = (a: TextTarget, b: TextTarget) => {
      const aRanges = a.activeRanges;
      const bRanges = b.activeRanges;
      if (!aRanges || !bRanges) return true;
      return aRanges.some(([aStart, aEnd]) =>
        bRanges.some(([bStart, bEnd]) => aStart < bEnd && bStart < aEnd)
      );
    };
    const measured = targets.map((target) => ({
      ...target,
      box: target.rotation ? rotatedBox(target.box, target.rotation) : target.box,
    }));
    for (let first = 0; first < measured.length; first++) {
      for (let second = first + 1; second < measured.length; second++) {
        const a = measured[first];
        const b = measured[second];
        if ((a.groupId && a.groupId === b.groupId) ||
            (a.originId && a.originId === b.originId) ||
            (a.text !== undefined && a.text === b.text) ||
            !timeIntersects(a, b) || !intersects(a.box, b.box)) continue;
        add('text-overlap', 'designer_preflight_text_overlap', {
          target: targetName(output, pageNumber),
        }, outputIndex, pageNumber, b.elementId, b.clip);
      }
    }
  };

  const backgroundColor = (output: DesignerOutput | VideoOutput, pageNumber: number): string | null => {
    const bg = 'children' in output ? pageBackground(output, pageNumber) : output.bg;
    if (bg?.texture) return null;
    if (bg) return bg.type === 'color' ? bg.color || null : null;
    return 'children' in output ? output.background || '#ffffff' : '#000000';
  };

  const contrast = (
    output: DesignerOutput | VideoOutput,
    pageNumber: number,
    outputIndex: number,
    target: { id: string; fill?: string; fillGradient?: unknown },
    clip?: DesignerPreflightFinding['clip'],
    backdrop?: string,
  ) => {
    if (target.fillGradient) {
      unassess('contrast', 'designer_preflight_unassessed_contrast_gradient', output, outputIndex, pageNumber, target.id, clip);
      return;
    }
    const background = backdrop || backgroundColor(output, pageNumber);
    const foreground = target.fill || '#000000';
    const ratio = background && foreground ? getContrastRatio(foreground, background) : null;
    if (ratio === null) {
      unassess('contrast', 'designer_preflight_unassessed_contrast_image', output, outputIndex, pageNumber, target.id, clip);
      return;
    }
    if (ratio < 4.5) {
      add('low-contrast', 'designer_preflight_low_contrast', {
        ratio: ratio.toFixed(1), target: targetName(output, pageNumber),
      }, outputIndex, pageNumber, target.id, clip);
    }
  };

  type TextLayout = { box: Box; overflow: boolean };

  const staticTextLayout = (sourceElement: DesignerElement): TextLayout | null => {
    // Measure what the renderers draw: vertical layers are projected to one
    // grapheme per line before layout, so the overflow check must be too.
    const element = projectTextOrientation(sourceElement);
    if (element.textPath || (element.curve || 0) !== 0) return null;
    if (element.richText?.length) {
      if (element.autoFit !== true || !element.richText.some((run) => run.text.trim())) return null;
      const measure = measureForRichText(element);
      if (!measure) return null;
      const fit = fitRichTextToBox({
        text: element.text ?? '',
        width: element.width,
        height: element.height,
        fontSize: element.fontSize || 16,
        lineHeight: element.lineHeight,
        letterSpacing: element.letterSpacing,
        align: element.align,
        autoFit: true,
        minFontSize: element.autoFitMinFontSize,
      }, element.richText, measure);
      if (!fit.segments.length) return null;
      const top = element.verticalAlign === 'middle'
        ? Math.max(0, (element.height - fit.height) / 2)
        : element.verticalAlign === 'bottom'
          ? Math.max(0, element.height - fit.height)
          : 0;
      const left = Math.min(...fit.segments.map((seg) => seg.x));
      const right = Math.max(...fit.segments.map((seg) => seg.x + seg.width));
      return {
        box: {
          x: element.x + left,
          y: element.y + top,
          width: right - left,
          height: fit.height,
          pivotX: element.x,
          pivotY: element.y,
        },
        overflow: !fit.fits,
      };
    }
    if (!element.text?.trim()) return null;
    const measure = measureForElement(element);
    if (!measure) return null;
    const fontSize = element.fontSize || 16;
    const scaleX = element.textScaleX || 1;
    const fit = fitTextToBox({
      text: element.text,
      width: element.width,
      height: element.height,
      fontSize,
      lineHeight: element.lineHeight,
      letterSpacing: element.letterSpacing,
      scaleX: element.textScaleX,
      textTransform: element.textTransform,
      paragraphSpacing: element.paragraphSpacing,
      firstLineIndent: element.firstLineIndent,
      autoFit: element.autoFit,
      minFontSize: element.autoFitMinFontSize,
    }, measure);
    const widths = fit.lines.map((line) =>
      measureLineWidth(line, fit.fontSize, element.letterSpacing || 0, measure, scaleX));
    const contentHeight = fit.lines.reduce((sum, _line, index) => sum + fit.lineHeight + fit.lineGaps[index], 0);
    const top = element.verticalAlign === 'middle'
      ? Math.max(0, (element.height - contentHeight) / 2)
      : element.verticalAlign === 'bottom'
        ? Math.max(0, element.height - contentHeight)
        : 0;
    const align = element.align || 'left';
    let left = Infinity;
    let right = -Infinity;
    fit.lines.forEach((_line, index) => {
      const indent = (fit.lineIndents[index] || 0) * scaleX;
      const available = element.width - indent;
      const width = widths[index];
      const justified = align === 'justify' && index < fit.lines.length - 1 && !fit.paragraphStarts[index + 1] && width <= available;
      const lineLeft = justified
        ? indent
        : align === 'right'
          ? element.width - width
          : align === 'center'
            ? indent + (available - width) / 2
            : indent;
      left = Math.min(left, lineLeft);
      right = Math.max(right, justified ? indent + available : lineLeft + width);
    });
    return {
      box: {
        x: element.x + left,
        y: element.y + top,
        width: right - left,
        height: contentHeight,
        pivotX: element.x,
        pivotY: element.y,
      },
      overflow: contentHeight > element.height + 0.5 || widths.some((width, index) =>
        width + (fit.lineIndents[index] || 0) * scaleX > element.width + 0.5),
    };
  };

  const videoTextLayout = (clip: VideoClip): TextLayout | null => {
    if (!clip.text?.trim()) return null;
    const measure = measureForElement(clip as unknown as DesignerElement);
    if (!measure) return null;
    const fontSize = clip.fontSize || 16;
    const width = clip.width || 1;
    const height = clip.height || 1;
    const align = clip.align || 'left';
    const text = textForOrientation(clip.text, clip.textOrientation);
    const all = layoutVideoText(text, width, Number.MAX_SAFE_INTEGER, fontSize, (line) => measure(line, fontSize), align);
    const visible = layoutVideoText(text, width, height, fontSize, (line) => measure(line, fontSize), align);
    let left = Infinity;
    let right = -Infinity;
    all.forEach((line) => {
      const justified = align === 'justify' && !line.lastInParagraph;
      const lineLeft = justified ? 0 : align === 'right' ? width - line.width : align === 'center' ? (width - line.width) / 2 : 0;
      left = Math.min(left, lineLeft);
      right = Math.max(right, justified ? width : lineLeft + line.width);
    });
    return {
      box: {
        x: (clip.x || 0) + left,
        y: clip.y || 0,
        width: right - left,
        height: all.length * fontSize,
        pivotX: clip.x,
        pivotY: clip.y,
      },
      overflow: all.length > visible.length || all[visible.length - 1]?.text !== visible[visible.length - 1]?.text,
    };
  };

  const captionTextLayout = (clip: VideoClip): TextLayout | null => {
    const words = clip.words;
    // A caption paints its `words`; without them the renderer draws nothing.
    // Never fall back to generic long-token wrapping, which can split a word
    // the caption renderers leave intact.
    if (!words?.length) return null;
    const baseWeight = clip.fontWeight || 700;
    const element = {
      ...clip,
      fontWeight: baseWeight,
      fontFamily: clip.fontFamily || 'Arial',
    } as unknown as DesignerElement;
    const measure = measureForElement(element);
    if (!measure) return null;
    const fontSize = clip.fontSize || 28;
    const width = clip.width || 1;
    const height = clip.height || 1;
    const measures = new Map<number, ReturnType<typeof measureForElement>>([[baseWeight, measure]]);
    const measureAt = (weight?: number) => {
      const resolved = weight || baseWeight;
      if (!measures.has(resolved)) {
        measures.set(resolved, measureForElement({ ...element, fontWeight: resolved } as DesignerElement));
      }
      return measures.get(resolved);
    };

    let overflowX = false;
    let overflowY = false;
    let paintedLeft = 0;
    let paintedRight = 0;
    let paintedTop = 0;
    let paintedBottom = 0;
    const strokeWidth = clip.textStroke?.width || 0;
    const assess = (styled: { word: string; scale?: number; weight?: number; background?: boolean }[]) => {
      let available = true;
      const layout = layoutCaptionWords(styled, width, height, fontSize, (text, size, weight) => {
        const wordMeasure = measureAt(weight);
        if (!wordMeasure) {
          available = false;
          return 0;
        }
        return wordMeasure(text, size);
      }, { strokeWidth });
      if (!available) return false;
      overflowX ||= layout.overflowX;
      overflowY ||= layout.overflowY;
      paintedLeft = Math.min(paintedLeft, layout.paintedLeft);
      paintedRight = Math.max(paintedRight, layout.paintedRight);
      paintedTop = Math.min(paintedTop, layout.paintedTop);
      paintedBottom = Math.max(paintedBottom, layout.paintedBottom);
      return true;
    };

    // Captions only change size/weight for the word being spoken, so assess
    // every frame where the active word can change (each start and end, plus a
    // frame with no active word — overlapping timings activate a later word
    // only once the earlier one ends). Very long word lists take the
    // conservative maximum instead of an O(n²) sweep.
    if (words.length <= 64) {
      const frames = [-1, ...words.flatMap((word) => [word.startMs, word.endMs])];
      for (const relativeMs of frames) {
        const states = captionWordStates(words, relativeMs, clip.captionStyle, clip.fill || '#ffffff');
        if (!assess(words.map((word, index) => ({
          word: word.word,
          scale: states[index]?.scale ?? 1,
          weight: states[index]?.weight || undefined,
          background: Boolean(states[index]?.background),
        })))) return null;
      }
    } else {
      const preset = captionPreset(clip.captionStyle?.preset);
      if (!assess(words.map((word) => ({
        word: word.word,
        scale: preset.id === 'word-pop' ? WORD_POP_SCALE : 1,
        weight: preset.id === 'bold-highlight' ? 900 : undefined,
        background: preset.id === 'box-highlight',
      })))) return null;
    }

    // A word-pop word rises above its line and a background box or stroke adds
    // ink around the glyph, so extend the measured box to every painted edge;
    // box/canvas checks and overlap then see what the renderers actually draw.
    const left = Math.min(0, paintedLeft);
    const top = Math.min(0, paintedTop);
    return {
      box: {
        x: (clip.x || 0) + left,
        y: (clip.y || 0) + top,
        width: paintedRight - left,
        height: paintedBottom - top,
        pivotX: clip.x,
        pivotY: clip.y,
      },
      overflow: overflowX || overflowY,
    };
  };

  const missingLinkedElements = findMissingLinkedElements(doc).findings;

  doc.outputs.forEach((output, outputIndex) => {
    const pages = selected.get(outputIndex);
    if (!pages) return;
    const missingCount = missingLinkedElements.filter(
      (finding) => finding.outputIndex === outputIndex
    ).length;
    if (pages.includes(0) && missingCount) {
      add('missing-elements', 'designer_preflight_missing_linked_elements', {
        target: targetName(output, 0), count: missingCount,
      }, outputIndex, 0);
    }

    if ('children' in output) {
      for (const pageNumber of pages) {
        const children = pageChildren(output, pageNumber);
        const bg = pageBackground(output, pageNumber);
        if (bg?.type === 'image' && !bg.src && !bg.fileId) {
          add('missing-media', 'designer_preflight_missing_media', { target: targetName(output, pageNumber) }, outputIndex, pageNumber);
        }
        const textTargets: TextTarget[] = [];
        children.forEach((element, index) => {
          if (element.hidden || (element.opacity ?? 1) <= 0) return;
          if (element.type === 'image' && !element.src && !element.fileId) {
            add('missing-media', 'designer_preflight_missing_media', { target: targetName(output, pageNumber) }, outputIndex, pageNumber, element.id);
          }
          if (element.type !== 'text') return;
          if (!element.text?.trim() && !element.richText?.length) return;
          const layout = staticTextLayout(element);
          const outsideCanvas = layout && consistencyBoxOutsideCanvas(
            element.rotation ? rotatedBox(layout.box, element.rotation) : layout.box,
            output
          );
          if (layout) textTargets.push({
            box: layout.box,
            rotation: element.rotation,
            elementId: element.id,
            groupId: element.groupId,
            originId: element.originId,
            text: element.text ?? element.richText?.map((run) => run.text).join(''),
          });
          safeZone(output, layout?.box || null, element.rotation, outputIndex, pageNumber, element.id);
          const center = { x: element.x + element.width / 2, y: element.y + element.height / 2 };
          const backdrop = children.slice(0, index).reverse().find((candidate) =>
            candidate.type !== 'text' && !candidate.hidden && (candidate.opacity ?? 1) > 0 &&
            center.x >= candidate.x && center.x <= candidate.x + candidate.width &&
            center.y >= candidate.y && center.y <= candidate.y + candidate.height);
          if (element.richText?.length) {
            unassess('contrast', 'designer_preflight_unassessed_contrast_rich_text', output, outputIndex, pageNumber, element.id);
          } else if (backdrop) {
            if (backdrop.fill && !backdrop.fillGradient && (backdrop.opacity ?? 1) >= 1) {
              contrast(output, pageNumber, outputIndex, {
                id: element.id,
                fill: element.fill,
                fillGradient: element.fillGradient,
              }, undefined, backdrop.fill);
            } else {
              unassess('contrast', 'designer_preflight_unassessed_contrast_image', output, outputIndex, pageNumber, element.id);
            }
          } else {
            contrast(output, pageNumber, outputIndex, {
              id: element.id,
              fill: element.fill,
              fillGradient: element.fillGradient,
            });
          }
          if (!layout) unassess('text', 'designer_preflight_unassessed_text_measurement', output, outputIndex, pageNumber, element.id);
          else if (layout.overflow || outsideCanvas) add('text-overflow', 'designer_preflight_text_overflow', { target: targetName(output, pageNumber) }, outputIndex, pageNumber, element.id);
        });
        addTextOverlaps(textTargets, output, outputIndex, pageNumber);
      }
      return;
    }

    if (output.bg?.type === 'image' && !output.bg.src && !output.bg.fileId) {
      add('missing-media', 'designer_preflight_missing_media', { target: output.name }, outputIndex, 0);
    }
    const visualMedia = output.tracks.some((track) =>
      !track.hidden && ['video', 'image', 'sticker', 'raster'].includes(track.type) &&
      track.clips.some((clip) => (clip.opacity ?? 1) > 0));
    const textTargets: TextTarget[] = [];
    output.tracks.forEach((track) => {
      if (track.hidden) return;
      const transitionLeadIns = new Map<string, [number, number]>();
      const sorted = [...track.clips].sort((a, b) => a.startMs - b.startMs);
      for (let index = 0; index < sorted.length - 1; index++) {
        const from = sorted[index];
        const to = sorted[index + 1];
        const duration = Math.min(from.transitionOut?.durationMs ?? 0, to.transitionIn?.durationMs ?? 0);
        if (duration > 0 && from.endMs <= to.startMs) {
          transitionLeadIns.set(to.id, [from.endMs - duration, from.endMs]);
        }
      }
      track.clips.forEach((clip) => {
        if ((clip.opacity ?? 1) <= 0) return;
        if (['video', 'image', 'sticker', 'raster'].includes(track.type) && !clip.src && !clip.fileId && !clip.frames?.length) {
          add('missing-media', 'designer_preflight_missing_media', { target: output.name }, outputIndex, 0, undefined, {
            trackId: track.id, clipId: clip.id,
          });
        }
        if (!['text', 'caption'].includes(track.type)) return;
        // Nothing paints: an empty text clip, or a caption with neither text nor words.
        if (!clip.text?.trim() && !clip.words?.length) return;
        const layout = track.type === 'caption' ? captionTextLayout(clip) : videoTextLayout(clip);
        const outsideCanvas = layout && consistencyBoxOutsideCanvas(
          clip.rotation ? rotatedBox(layout.box, clip.rotation) : layout.box,
          output
        );
        const clipTarget = { trackId: track.id, clipId: clip.id };
        const leadIn = transitionLeadIns.get(clip.id);
        if (layout) textTargets.push({
          box: layout.box,
          rotation: clip.rotation,
          clip: clipTarget,
          groupId: clip.groupId,
          originId: clip.originId,
          text: clip.text,
          activeRanges: Number.isFinite(clip.startMs) && Number.isFinite(clip.endMs)
            ? [
                [clip.startMs, clip.endMs + (clip.freezeAtMs || 0)],
                ...(leadIn ? [leadIn] : []),
              ]
            : undefined,
        });
        safeZone(output, layout?.box || null, clip.rotation, outputIndex, 0, undefined, clipTarget);
        if (visualMedia) unassess('contrast', 'designer_preflight_unassessed_contrast_image', output, outputIndex, 0, undefined, clipTarget);
        else contrast(output, 0, outputIndex, { id: clip.id, fill: clip.fill }, clipTarget);
        if (!layout) unassess('text', 'designer_preflight_unassessed_text_measurement', output, outputIndex, 0, undefined, clipTarget);
        else if (layout.overflow || outsideCanvas) add('text-overflow', 'designer_preflight_text_overflow', { target: output.name }, outputIndex, 0, undefined, clipTarget);
      });
    });
    addTextOverlaps(textTargets, output, outputIndex, 0);
  });

  return { findings, unassessed, unassessedItems };
};
