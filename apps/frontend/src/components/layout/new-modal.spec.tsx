import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FC } from 'react';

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

const CALLER_CLASSES =
  'w-[100%] max-w-[min(820px,calc(100vw-24px))] text-textColor';

const CardHarness: FC = () => {
  const { openModal, closeAll } = useModals();
  return (
    <>
      <button
        type="button"
        onClick={() =>
          openModal({
            title: 'Files preview',
            classNames: { modal: CALLER_CLASSES },
            size: '80%',
            children: <div>preview body</div>,
          })
        }
      >
        open
      </button>
      <button type="button" onClick={closeAll}>
        close all
      </button>
    </>
  );
};

const cardFor = (token: string) => {
  const dialog = screen.getByRole('dialog');
  return Array.from(dialog.querySelectorAll<HTMLElement>('div')).find((el) =>
    el.classList.contains(token)
  );
};

describe('modal card', () => {
  afterEach(() => {
    const closeAll = screen.queryByText('close all');
    if (closeAll) fireEvent.click(closeAll);
  });

  it('renders caller classNames.modal on the card alongside the viewport cap', async () => {
    render(
      <ModalManager>
        <CardHarness />
      </ModalManager>
    );

    fireEvent.click(screen.getByText('close all'));
    fireEvent.click(screen.getByText('open'));
    await waitFor(() => screen.getByRole('dialog'));

    const card = cardFor('max-w-[min(820px,calc(100vw-24px))]');
    expect(card).toBeTruthy();
    expect(card!.classList.contains('w-[100%]')).toBe(true);
    expect(card!.classList.contains('text-textColor')).toBe(true);
    expect(card!.classList.contains('modal-card-viewport-cap')).toBe(true);
    expect(card!.style.width).toBe('80%');
  });

  it('keeps the viewport cap when the caller supplies no modal classes', async () => {
    const NoClassesHarness: FC = () => {
      const { openModal, closeAll } = useModals();
      return (
        <>
          <button
            type="button"
            onClick={() =>
              openModal({ title: 'Plain', children: <div>plain body</div> })
            }
          >
            open plain
          </button>
          <button type="button" onClick={closeAll}>
            close all
          </button>
        </>
      );
    };

    render(
      <ModalManager>
        <NoClassesHarness />
      </ModalManager>
    );

    fireEvent.click(screen.getByText('close all'));
    fireEvent.click(screen.getByText('open plain'));
    await waitFor(() => screen.getByRole('dialog'));

    const card = cardFor('modal-card-viewport-cap');
    expect(card).toBeTruthy();
    expect(card!.classList.contains('modal-card-auto-width')).toBe(true);
    expect(card!.classList.contains('w-fit')).toBe(false);
    expect(card!.classList.contains('md:max-w-none')).toBe(false);
  });
});
