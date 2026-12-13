import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

const h = vi.hoisted(() => ({
  closeAll: vi.fn(),
  customClose: vi.fn(),
  deleteDialog: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll: h.closeAll }),
}));

vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    useT: () => (key: string, fallback: string) =>
      key === 'close' ? 'Close' : fallback,
  })
);

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: h.deleteDialog,
}));

import { ModalWrapperComponent } from './modal.wrapper.component';

// jsdom has no layout engine; the component scrolls its anchor into view on mount.
Element.prototype.scrollIntoView = vi.fn();

describe('ModalWrapperComponent close control', () => {
  beforeEach(() => {
    h.closeAll.mockReset();
    h.customClose.mockReset();
    h.deleteDialog.mockReset();
  });

  afterEach(() => cleanup());

  it('exposes a keyboard-focusable button named Close', () => {
    render(
      <ModalWrapperComponent title="Compose post">
        <p>Body</p>
      </ModalWrapperComponent>
    );

    const close = screen.getByRole('button', { name: 'Close' });
    expect(close.tagName).toBe('BUTTON');
    close.focus();
    expect(document.activeElement).toBe(close);
  });

  it('closes the modal when the default close button is pressed', () => {
    render(
      <ModalWrapperComponent title="Compose post">
        <p>Body</p>
      </ModalWrapperComponent>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(h.closeAll).toHaveBeenCalledTimes(1);
  });

  it('runs customClose instead of closing all modals', () => {
    render(
      <ModalWrapperComponent title="Compose post" customClose={h.customClose}>
        <p>Body</p>
      </ModalWrapperComponent>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(h.customClose).toHaveBeenCalledTimes(1);
    expect(h.closeAll).not.toHaveBeenCalled();
  });
});
