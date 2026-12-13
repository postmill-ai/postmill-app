import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StickerPreview } from './sticker-preview';
import { DEFAULT_STICKER_SETTINGS } from './sticker-preset';

vi.mock('react-konva', () => ({
  Stage: ({ children, width, height }: { children: React.ReactNode; width: number; height: number }) => (
    <div data-testid="stage" data-width={width} data-height={height}>{children}</div>
  ),
  Layer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('./elements', () => ({
  CanvasElements: ({ elements }: { elements: any[] }) => (
    <div
      data-testid="elements"
      data-width={elements[0].width}
      data-stroke-size={elements[0].styles[0].size}
    />
  ),
}));

describe('StickerPreview', () => {
  it('scales the temporary document instead of rasterizing effects at source resolution', () => {
    render(
      <StickerPreview
        asset={{ url: '/cutout.png', naturalWidth: 1000, naturalHeight: 800 }}
        settings={DEFAULT_STICKER_SETTINGS}
      />,
    );

    expect(Number(screen.getByTestId('stage').getAttribute('data-width'))).toBe(348);
    expect(Number(screen.getByTestId('elements').getAttribute('data-width'))).toBeCloseTo(339.8058, 3);
    expect(Number(screen.getByTestId('elements').getAttribute('data-stroke-size'))).toBeCloseTo(4.0777, 3);
  });
});
