import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Button } from '@postmill-ai/react/form/button';

describe('Button loading accessibility', () => {
  it('keeps its accessible name and marks the control busy while loading', () => {
    render(<Button loading>Submit for review</Button>);

    const button = screen.getByRole('button', { name: 'Submit for review' });
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.getAttribute('aria-disabled')).toBeNull();
  });

  it('retains the accessible name with native disabled behavior', () => {
    render(<Button loading disabled>Submit for review</Button>);

    const button = screen.getByRole('button', { name: 'Submit for review' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
  });
});
