import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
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

  it('keeps Tab on a dialog with no focusable controls', () => {
    const dialog = renderModal({ withCloseButton: false });
    expect(document.activeElement).toBe(dialog);

    expect(fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(dialog);
    expect(fireEvent.keyDown(dialog, { key: 'Tab' })).toBe(false);
    expect(document.activeElement).toBe(dialog);
  });

  it('wraps Tab from the focused dialog container in both directions', () => {
    const offsetParent = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetParent'
    );
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
      configurable: true,
      get() {
        return this.parentElement;
      },
    });

    try {
      render(
        <ModalManager>
          <Harness body={<button type="button">Approve</button>} />
        </ModalManager>
      );
      fireEvent.click(screen.getByText('close-all'));
      fireEvent.click(screen.getByText('open'));
      const dialog = screen.getByRole('dialog');
      const close = screen.getByRole('button', { name: 'Close' });
      const approve = screen.getByRole('button', { name: 'Approve' });
      expect(document.activeElement).toBe(close);

      fireEvent.click(screen.getByText('Test modal'));
      dialog.focus();
      fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(approve);

      dialog.focus();
      fireEvent.keyDown(dialog, { key: 'Tab' });
      expect(document.activeElement).toBe(close);
    } finally {
      if (offsetParent) {
        Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetParent);
      }
    }
  });
});
