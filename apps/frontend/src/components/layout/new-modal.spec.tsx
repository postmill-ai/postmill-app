import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FC, ReactNode } from 'react';

const mockT = vi.fn((_key: string, fallback?: string) => fallback ?? _key);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

vi.mock('@postmill-ai/react/translation/i18next', () => ({
  default: { t: (_key: string, fallback?: string) => fallback ?? _key },
}));

import {
  ModalManager,
  useModals,
} from '@postmill-ai/frontend/components/layout/new-modal';

// The modal store lives at module scope, so every render starts by clearing
// whatever a previous test left open.
const Harness: FC<{
  params?: Record<string, unknown>;
  body?: ReactNode;
}> = ({ params = {}, body = <div>Modal body</div> }) => {
  const { openModal, closeAll } = useModals();
  return (
    <div>
      <button
        type="button"
        onClick={() =>
          openModal({ title: 'Test modal', children: body, ...params })
        }
      >
        open
      </button>
      <button type="button" onClick={closeAll}>
        close-all
      </button>
    </div>
  );
};

const renderModal = (params: Record<string, unknown> = {}) => {
  render(
    <ModalManager>
      <Harness params={params} />
    </ModalManager>
  );
  fireEvent.click(screen.getByText('close-all'));
  fireEvent.click(screen.getByText('open'));
  return screen.getByRole('dialog');
};

describe('modal dismissal', () => {
  afterEach(() => {
    cleanup();
  });

  it('closes when the backdrop is clicked by default', async () => {
    const dialog = renderModal();
    fireEvent.click(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('stays open on a backdrop click when closeOnClickOutside is false', async () => {
    const dialog = renderModal({ closeOnClickOutside: false });
    fireEvent.click(dialog);
    fireEvent.click(dialog);
    expect(screen.getByRole('dialog')).toBe(dialog);
    // The explicit close button is still available for this modal.
    fireEvent.click(dialog.querySelector('.mantine-Modal-close')!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('does not close when the card content is clicked', async () => {
    const dialog = renderModal();
    fireEvent.click(screen.getByText('Modal body'));
    expect(screen.getByRole('dialog')).toBe(dialog);
  });

  it('closes on Escape by default', async () => {
    renderModal();
    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('ignores Escape when closeOnEscape is false', async () => {
    const dialog = renderModal({ closeOnEscape: false });
    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' });
    expect(screen.getByRole('dialog')).toBe(dialog);
  });

  it('only lets the topmost stacked modal react to Escape', async () => {
    render(
      <ModalManager>
        <Harness />
      </ModalManager>
    );
    fireEvent.click(screen.getByText('close-all'));
    fireEvent.click(screen.getByText('open'));
    fireEvent.click(screen.getByText('open'));
    expect(screen.getAllByRole('dialog')).toHaveLength(2);
    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' });
    await waitFor(() =>
      expect(screen.getAllByRole('dialog')).toHaveLength(1)
    );
  });
});
