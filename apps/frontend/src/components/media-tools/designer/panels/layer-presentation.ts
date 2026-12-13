import type { DesignerElement } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';

const titleCase = (value: string) => value
  .replace(/[-_]+/g, ' ')
  .replace(/\b\w/g, (character) => character.toUpperCase());

export const layerBaseName = (element: DesignerElement): string => {
  switch (element.type) {
    case 'text':
      return element.text?.trim().slice(0, 30) || 'Text';
    case 'shape':
      return element.shape ? titleCase(element.shape) : 'Shape';
    case 'fill':
      return element.fillStyle?.type ? `${titleCase(element.fillStyle.type)} Fill` : 'Fill';
    case 'adjustment':
      return element.adjustment?.type ? titleCase(element.adjustment.type) : 'Adjustment';
    case 'raster':
      return 'Paint';
    default:
      return titleCase(element.type);
  }
};

const unnamedOccurrence = (children: DesignerElement[], element: DesignerElement) => {
  const base = layerBaseName(element);
  const index = children.findIndex((candidate) => candidate.id === element.id);
  return children.slice(0, Math.max(0, index)).filter((candidate) =>
    !candidate.name && layerBaseName(candidate) === base
  ).length + 1;
};

export const layerDisplayName = (
  children: DesignerElement[],
  element: DesignerElement
): string => {
  if (element.name?.trim()) return element.name.trim();
  const base = layerBaseName(element);
  if (element.type === 'text' && element.text?.trim()) return base;
  return `${base} ${unnamedOccurrence(children, element)}`;
};

export const generatedLayerName = (
  children: DesignerElement[],
  element: DesignerElement
): string | undefined => {
  if (element.type === 'text') return undefined;
  const base = layerBaseName(element);
  const used = new Set(children.map((child) => child.name?.trim().toLowerCase()).filter(Boolean));
  let index = 1;
  while (used.has(`${base} ${index}`.toLowerCase())) index++;
  return `${base} ${index}`;
};

export const sanitizeMediaLayerName = (name?: string): string | undefined => {
  const file = name?.split(/[\\/]/).pop()?.trim();
  if (!file) return undefined;
  const base = file
    .replace(/\.(avif|bmp|gif|jpe?g|png|svg|webp|mp4|webm|mov|mp3|wav|ogg|m4a)$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (!base) return undefined;
  if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(base)) return undefined;
  if (/^(?:file|media|image|upload)[-_]?[a-z0-9_-]{12,}$/i.test(base)) return undefined;
  if (/^[a-z0-9_]{24,}$/i.test(base)) return undefined;
  return base;
};
