import type {
  DesignerElement,
  DesignerLayerStyle,
  DesignerOutput,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { stylePadding } from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-styles';
import type { BackgroundRemovalAsset } from './background-removal';

export type StickerShape = 'cutout' | 'circle' | 'rounded';

export interface StickerSettings {
  color: string;
  thickness: number;
  shadow: boolean;
  shape: StickerShape;
}

export const DEFAULT_STICKER_SETTINGS: StickerSettings = {
  color: '#FFFFFF',
  thickness: 12,
  shadow: false,
  shape: 'cutout',
};

export const stickerStyles = (settings: StickerSettings): DesignerLayerStyle[] => [
  {
    type: 'stroke',
    enabled: true,
    color: settings.color,
    size: settings.thickness,
    position: 'outside',
    opacity: 1,
  },
  ...(settings.shadow ? [{
    type: 'drop-shadow' as const,
    enabled: true,
    color: '#000000',
    opacity: 0.75,
    angle: 120,
    useGlobalLight: true,
    distance: 6,
    size: 8,
  }] : []),
];

export const stickerPatch = (
  settings: StickerSettings,
  existingStyles: DesignerLayerStyle[] = [],
): Pick<DesignerElement, 'styles' | 'mask'> => ({
  styles: [
    ...existingStyles.filter((style) => style.type !== 'stroke' && style.type !== 'drop-shadow'),
    ...stickerStyles(settings),
  ],
  mask: settings.shape === 'cutout'
    ? undefined
    : {
        type: 'shape',
        shape: settings.shape === 'circle' ? 'ellipse' : 'rounded-rect',
        cornerRadius: settings.shape === 'rounded' ? 8 : undefined,
      },
});

export const stickerExportOutput = (
  asset: BackgroundRemovalAsset,
  settings: StickerSettings,
): DesignerOutput => {
  const width = asset.naturalWidth;
  const height = asset.naturalHeight;
  if (!width || !height || width < 1 || height < 1) {
    throw new Error('Could not determine the cutout dimensions.');
  }
  const patch = stickerPatch(settings);
  const padding = stylePadding(patch.styles);
  const element: DesignerElement = {
    id: 'sticker',
    type: 'image',
    x: padding,
    y: padding,
    width,
    height,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    src: asset.url,
    fileId: asset.fileId,
    naturalWidth: width,
    naturalHeight: height,
    fitMode: 'contain',
    ...patch,
  };
  return {
    id: 'sticker-export',
    formatId: 'custom',
    name: 'Sticker',
    width: Math.ceil(width + padding * 2),
    height: Math.ceil(height + padding * 2),
    background: '#ffffff00',
    children: [element],
  };
};
