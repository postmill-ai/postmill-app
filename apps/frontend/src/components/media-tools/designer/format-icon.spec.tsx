import React from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { FormatIcon } from './format-icon';

describe('FormatIcon', () => {
  it('shows the aspect-ratio glyph when a provider logo fails to load', () => {
    render(<FormatIcon provider="instagram" width={1080} height={1080} />);

    const image = screen.getByRole('img', { name: 'instagram' });
    expect(image.getAttribute('src')).toContain('/icons/platforms/instagram.png');
    fireEvent.error(image);

    expect(screen.queryByRole('img', { name: 'instagram' })).toBeNull();
    expect(screen.getByTestId('format-aspect-glyph')).toBeTruthy();
  });

  it('uses the glyph for provider-less formats', () => {
    render(<FormatIcon width={1200} height={628} />);

    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByTestId('format-aspect-glyph')).toBeTruthy();
  });

  it('tries a new provider logo after a previous provider fails', () => {
    const { rerender } = render(
      <FormatIcon provider="instagram" width={1080} height={1080} />
    );
    fireEvent.error(screen.getByRole('img', { name: 'instagram' }));

    rerender(<FormatIcon provider="facebook" width={1080} height={1080} />);

    expect(screen.queryByTestId('format-aspect-glyph')).toBeNull();
    expect(screen.getByRole('img', { name: 'facebook' })).toBeTruthy();
  });
});
