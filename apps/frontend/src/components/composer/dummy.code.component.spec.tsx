import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll: vi.fn(), closeCurrent: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

import { DummyCodeComponent } from './dummy.code.component';

describe('DummyCodeComponent close control', () => {
  afterEach(() => cleanup());

  it('exposes a Close button with a hidden decorative glyph', () => {
    render(<DummyCodeComponent code={{ ok: true }} />);

    const close = screen.getByRole('button', { name: 'Close' });
    expect(close.tagName).toBe('BUTTON');
    expect(close.querySelector('svg')?.getAttribute('aria-hidden')).toBe(
      'true'
    );
  });
});
