import type {
  DesignerDoc,
  DesignerElement,
  DesignerOutput,
} from './designer-doc.schema';
import { outputsLinkedForInsertion } from './apply-linked';
import { pageChildren, pageCount } from './designer-doc.pages';
import { getEnforcedSafeZones } from './safe-zones';

export type ConsistencyBox = {
  x: number;
  y: number;
  width: number;
  height: number;
  pivotX?: number;
  pivotY?: number;
};

export type OffCanvasTextFinding = {
  outputIndex: number;
  pageNumber: number;
  elementId: string;
  originId?: string;
  box: ConsistencyBox;
};

export type SafeZoneOverlapFinding = {
  outputIndex: number;
  pageNumber: number;
  elementId: string;
  originId?: string;
  elementType: DesignerElement['type'];
  zone: string;
  box: ConsistencyBox;
};

export type MissingLinkedElementFinding = {
  outputIndex: number;
  pageNumber: 0;
  primaryElementId: string;
  originId: string;
  elementType: DesignerElement['type'];
};

export type FormatConsistencyUnassessed = {
  code: 'missing-origin-links';
  outputIndex: number;
  elementIds: string[];
};

export type ImageFormatConsistency = {
  offCanvasText: OffCanvasTextFinding[];
  safeZoneOverlaps: SafeZoneOverlapFinding[];
  missingLinkedElements: MissingLinkedElementFinding[];
  unassessed: FormatConsistencyUnassessed[];
};

export const rotatedConsistencyBox = (
  box: ConsistencyBox,
  rotation: number
): ConsistencyBox => {
  const radians = rotation * Math.PI / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const pivotX = box.pivotX ?? box.x;
  const pivotY = box.pivotY ?? box.y;
  const points = [
    [0, 0], [box.width, 0], [0, box.height], [box.width, box.height],
  ].map(([x, y]) => ({
    x: pivotX + (box.x - pivotX + x) * cos - (box.y - pivotY + y) * sin,
    y: pivotY + (box.x - pivotX + x) * sin + (box.y - pivotY + y) * cos,
  }));
  const left = Math.min(...points.map((point) => point.x));
  const top = Math.min(...points.map((point) => point.y));
  return {
    x: left,
    y: top,
    width: Math.max(...points.map((point) => point.x)) - left,
    height: Math.max(...points.map((point) => point.y)) - top,
  };
};

export const consistencyBoxOutsideCanvas = (
  box: ConsistencyBox,
  output: Pick<DesignerOutput, 'width' | 'height'>,
  tolerance = 0.5
) => box.x < -tolerance || box.y < -tolerance ||
  box.x + box.width > output.width + tolerance ||
  box.y + box.height > output.height + tolerance;

const visible = (element: DesignerElement) =>
  !element.hidden && (element.opacity ?? 1) > 0;

const elementBox = (element: DesignerElement): ConsistencyBox | null => {
  if (![element.x, element.y, element.width, element.height].every(Number.isFinite)) {
    return null;
  }
  return {
    x: element.x,
    y: element.y,
    width: element.width,
    height: element.height,
    pivotX: element.x,
    pivotY: element.y,
  };
};

export const findOffCanvasText = (doc: DesignerDoc): OffCanvasTextFinding[] => {
  const findings: OffCanvasTextFinding[] = [];
  doc.outputs.forEach((output, outputIndex) => {
    if (!('children' in output)) return;
    for (let pageNumber = 0; pageNumber < pageCount(output); pageNumber++) {
      pageChildren(output, pageNumber).forEach((element) => {
        if (element.type !== 'text' || !visible(element) ||
            (!element.text?.trim() && !element.richText?.length)) return;
        const box = elementBox(element);
        if (!box) return;
        const bounds = element.rotation ? rotatedConsistencyBox(box, element.rotation) : box;
        if (consistencyBoxOutsideCanvas(bounds, output)) {
          findings.push({
            outputIndex,
            pageNumber,
            elementId: element.id,
            originId: element.originId,
            box: bounds,
          });
        }
      });
    }
  });
  return findings;
};

const boxesIntersect = (a: ConsistencyBox, b: ConsistencyBox) =>
  a.x < b.x + b.width && a.x + a.width > b.x &&
  a.y < b.y + b.height && a.y + a.height > b.y;

const auditableSafeZoneElement = (element: DesignerElement, output: DesignerOutput) => {
  if (!visible(element) || element.type === 'group') return false;
  if (element.type === 'text' && !element.text?.trim() && !element.richText?.length) return false;
  if (!['text', 'image', 'icon', 'path', 'shape', 'symbol', 'raster'].includes(element.type)) return false;
  return element.type === 'text' ||
    (element.width < output.width * 0.95 && element.height < output.height * 0.95);
};

export const findSafeZoneOverlaps = (doc: DesignerDoc): SafeZoneOverlapFinding[] => {
  const findings: SafeZoneOverlapFinding[] = [];
  doc.outputs.forEach((output, outputIndex) => {
    if (!('children' in output)) return;
    const zones = getEnforcedSafeZones(output.formatId, output.width, output.height)
      .filter((zone) => zone.kind === 'obstruction');
    if (!zones.length) return;
    for (let pageNumber = 0; pageNumber < pageCount(output); pageNumber++) {
      pageChildren(output, pageNumber).forEach((element) => {
        if (!auditableSafeZoneElement(element, output)) return;
        const box = elementBox(element);
        if (!box) return;
        const bounds = element.rotation ? rotatedConsistencyBox(box, element.rotation) : box;
        for (const zone of zones) {
          if (!boxesIntersect(bounds, zone)) continue;
          findings.push({
            outputIndex,
            pageNumber,
            elementId: element.id,
            originId: element.originId,
            elementType: element.type,
            zone: zone.label,
            box: bounds,
          });
        }
      });
    }
  });
  return findings;
};

export const findMissingLinkedElements = (doc: DesignerDoc): {
  findings: MissingLinkedElementFinding[];
  unassessed: FormatConsistencyUnassessed[];
} => {
  const primary = doc.outputs[0];
  const findings: MissingLinkedElementFinding[] = [];
  const unassessed: FormatConsistencyUnassessed[] = [];
  if (!primary || !('children' in primary)) return { findings, unassessed };

  const sourceElements = primary.children.filter(visible);
  const sourceWithOrigins = sourceElements.filter(
    (element): element is DesignerElement & { originId: string } => !!element.originId
  );
  const sourceWithoutOrigins = sourceElements.filter((element) => !element.originId);

  doc.outputs.forEach((output, outputIndex) => {
    if (outputIndex === 0 || !('children' in output) ||
        !outputsLinkedForInsertion(primary, output)) return;
    const targetOrigins = new Set(
      output.children.flatMap((element) => element.originId ? [element.originId] : [])
    );
    sourceWithOrigins.forEach((element) => {
      if (!targetOrigins.has(element.originId)) {
        findings.push({
          outputIndex,
          pageNumber: 0,
          primaryElementId: element.id,
          originId: element.originId,
          elementType: element.type,
        });
      }
    });
    if (sourceWithoutOrigins.length) {
      unassessed.push({
        code: 'missing-origin-links',
        outputIndex,
        elementIds: sourceWithoutOrigins.map((element) => element.id),
      });
    }
  });

  return { findings, unassessed };
};

export const analyzeImageFormatConsistency = (doc: DesignerDoc): ImageFormatConsistency => {
  const missing = findMissingLinkedElements(doc);
  return {
    offCanvasText: findOffCanvasText(doc),
    safeZoneOverlaps: findSafeZoneOverlaps(doc),
    missingLinkedElements: missing.findings,
    unassessed: missing.unassessed,
  };
};
