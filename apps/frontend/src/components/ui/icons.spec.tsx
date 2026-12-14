import React from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DragHandleIcon } from './icons';

describe('DragHandleIcon', () => {
  it('renders a blue disc with four light dots and no white backing shape', () => {
    const { container } = render(<DragHandleIcon />);
    const svg = container.querySelector('svg');

    expect(svg?.querySelector('ellipse')).toBeNull();
    const whiteShapes = Array.from(svg?.querySelectorAll('[fill="white"]') ?? []);
    expect(whiteShapes).toHaveLength(4);
    for (const shape of whiteShapes) {
      expect(shape.tagName.toLowerCase()).toBe('circle');
      expect(Number(shape.getAttribute('r'))).toBeGreaterThanOrEqual(1);
    }
    expect(svg?.querySelector('path')?.getAttribute('fill')).toBe('#618DFF');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 15 15');
  });
});
