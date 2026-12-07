type HistoryPatch = Record<string, unknown>;

const hasAny = (patch: HistoryPatch, keys: string[]) => keys.some((key) => key in patch);

export const elementCreationHistoryLabel = (type: string): string => {
  const labels: Record<string, string> = {
    text: 'Add text',
    image: 'Add image',
    shape: 'Add shape',
    path: 'Add path',
    raster: 'Add paint layer',
    icon: 'Add icon',
    symbol: 'Add symbol',
    group: 'Add group',
    fill: 'Add fill layer',
    adjustment: 'Add adjustment layer',
  };
  return labels[type] || 'Add layer';
};

export const clipCreationHistoryLabel = (type?: string): string => {
  const labels: Record<string, string> = {
    video: 'Add video clip',
    audio: 'Add audio',
    image: 'Add image clip',
    text: 'Add text clip',
    caption: 'Add caption',
    shape: 'Add shape clip',
    raster: 'Add paint clip',
  };
  return (type && labels[type]) || 'Add clip';
};

export const elementPatchHistoryLabel = (patch: HistoryPatch): string => {
  if (hasAny(patch, ['text', 'richText', 'words'])) return 'Edit text';
  if (hasAny(patch, ['fill', 'fillGradient'])) return 'Change fill color';
  if (hasAny(patch, ['stroke', 'textStroke'])) return 'Change stroke color';
  if (hasAny(patch, [
    'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'textAlign',
    'lineHeight', 'letterSpacing', 'textTransform', 'verticalAlign',
    'underline', 'lineThrough', 'curve',
  ])) return 'Format text';
  if (hasAny(patch, ['autoFit', 'autoFitMinFontSize', 'autoFitPrevious', 'autoFitPreviousMinFontSize'])) {
    return 'Change text auto-fit';
  }
  if (hasAny(patch, ['x', 'y'])) return 'Move layer';
  if (hasAny(patch, ['width', 'height'])) return 'Resize layer';
  if ('rotation' in patch) return 'Rotate layer';
  if ('opacity' in patch) return 'Change opacity';
  if (hasAny(patch, ['flipX', 'flipY'])) return 'Flip layer';
  if ('locked' in patch) return 'Change layer lock';
  if ('hidden' in patch) return 'Change layer visibility';
  if (hasAny(patch, ['parentId', 'groupId'])) return 'Change grouping';
  if ('blendMode' in patch) return 'Change blend mode';
  if ('crop' in patch) return 'Crop image';
  if ('focalPoint' in patch) return 'Change focal point';
  if (hasAny(patch, ['styles', 'textShadow', 'effects'])) return 'Edit layer effects';
  if (hasAny(patch, ['src', 'fileId'])) return 'Replace media';
  return 'Edit layer';
};

export const clipPatchHistoryLabel = (patch: HistoryPatch): string => {
  if (hasAny(patch, ['text', 'richText', 'words'])) return 'Edit text';
  if (hasAny(patch, ['fill', 'fillGradient', 'stroke', 'textStroke'])) return 'Change clip color';
  if (hasAny(patch, [
    'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'textAlign',
    'lineHeight', 'letterSpacing', 'textTransform',
  ])) return 'Format text';
  if (hasAny(patch, ['startMs', 'endMs', 'trimInMs'])) return 'Edit clip timing';
  if (hasAny(patch, ['x', 'y'])) return 'Move clip';
  if (hasAny(patch, ['width', 'height'])) return 'Resize clip';
  if ('rotation' in patch) return 'Rotate clip';
  if ('opacity' in patch) return 'Change opacity';
  if ('volume' in patch) return 'Change volume';
  if (hasAny(patch, ['fadeInMs', 'fadeOutMs'])) return 'Edit audio fades';
  if (hasAny(patch, ['speed', 'speedCurve'])) return 'Change clip speed';
  if (hasAny(patch, ['src', 'fileId'])) return 'Replace clip media';
  if (hasAny(patch, ['styles', 'filter', 'filters'])) return 'Edit clip effects';
  return 'Edit clip';
};
