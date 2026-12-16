import { FC, useEffect, useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}));

vi.mock('@postmill-ai/react/translation/i18next', () => ({
  default: { t: (_key: string, fallback?: string) => fallback ?? _key },
}));

import {
  areYouSure,
  DecisionEverywhere,
  ModalManager,
  useDecisionModal,
  useModals,
} from '@postmill-ai/frontend/components/layout/new-modal';

let closeAllModals: (() => void) | null = null;

const Harness: FC<{
  danger?: boolean;
  onlyApprove?: boolean;
  external?: boolean;
}> = ({ danger = false, onlyApprove = false, external = false }) => {
  const decision = useDecisionModal();
  const { closeAll } = useModals();
  const [result, setResult] = useState<boolean>();

  useEffect(() => {
    closeAllModals = closeAll;
    return () => {
      closeAllModals = null;
    };
  }, [closeAll]);

  const open = async () => {
    const options = {
      title: 'Confirm action',
      description: 'Continue with this action?',
      approveLabel: 'Save changes',
      cancelLabel: 'Keep editing',
      approveDanger: danger,
      onlyApprove,
    };
    const approved = external
      ? await areYouSure(options)
      : await decision.open(options);
    setResult(approved);
  };

  return (
    <div>
      <button type="button" onClick={open}>open</button>
      {result !== undefined && (
        <span data-testid="result">{String(result)}</span>
      )}
    </div>
  );
};

const renderHarness = (props: {
  danger?: boolean;
  onlyApprove?: boolean;
  external?: boolean;
} = {}) =>
  render(
    <ModalManager>
      <DecisionEverywhere />
      <Harness {...props} />
    </ModalManager>
  );

const openDecision = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  return screen.findByRole('dialog', { name: 'Confirm action' });
};

const primaryButtons = (dialog: HTMLElement) =>
  within(dialog)
    .getAllByRole('button')
    .filter((button) => button.classList.contains('bg-btnPrimary'));

const dismiss = (
  route: 'header' | 'Escape' | 'outside',
  dialog: HTMLElement
) => {
  if (route === 'header') {
    fireEvent.click(dialog.querySelector('.mantine-Modal-close')!);
  } else if (route === 'Escape') {
    fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' });
  } else {
    // The backdrop is the dialog element itself; the card stops propagation.
    fireEvent.click(dialog);
  }
};

describe('DecisionModal button variants', () => {
  afterEach(() => {
    act(() => closeAllModals?.());
    closeAllModals = null;
  });

  it('renders one primary approval and a secondary cancel', async () => {
    renderHarness();
    const dialog = await openDecision();
    const approve = within(dialog).getByRole('button', { name: 'Save changes' });
    const cancel = within(dialog).getByRole('button', { name: 'Keep editing' });

    expect(primaryButtons(dialog)).toEqual([approve]);
    expect(cancel.classList.contains('bg-btnSimple')).toBe(true);
    expect(cancel.classList.contains('bg-btnPrimary')).toBe(false);

    fireEvent.click(approve);
    await waitFor(() => expect(screen.getByTestId('result').textContent).toBe('true'));
  });

  it('renders destructive approval without making cancel primary', async () => {
    renderHarness({ danger: true });
    const dialog = await openDecision();
    const approve = within(dialog).getByRole('button', { name: 'Save changes' });
    const cancel = within(dialog).getByRole('button', { name: 'Keep editing' });

    expect(approve.classList.contains('bg-red-500/10')).toBe(true);
    expect(primaryButtons(dialog)).toHaveLength(0);
    expect(cancel.classList.contains('bg-btnSimple')).toBe(true);

    fireEvent.click(cancel);
    await waitFor(() => expect(screen.getByTestId('result').textContent).toBe('false'));
  });

  it('renders a single primary button for approve-only dialogs', async () => {
    renderHarness({ onlyApprove: true });
    const dialog = await openDecision();

    expect(
      within(dialog).getByRole('button', { name: 'Save changes' })
    ).toBeTruthy();
    expect(primaryButtons(dialog)).toHaveLength(1);
    expect(within(dialog).queryByRole('button', { name: 'Keep editing' })).toBeNull();
  });

  it('forwards destructive styling through areYouSure', async () => {
    renderHarness({ external: true, danger: true });
    const dialog = await openDecision();

    expect(
      within(dialog)
        .getByRole('button', { name: 'Save changes' })
        .classList.contains('bg-red-500/10')
    ).toBe(true);
    expect(
      within(dialog)
        .getByRole('button', { name: 'Keep editing' })
        .classList.contains('bg-btnSimple')
    ).toBe(true);
  });

  // The regression: Escape, the header close button, and a backdrop click ran
  // the modal's own onClose, which settled only the inner promise. The caller
  // awaiting areYouSure therefore never resumed.
  it.each(['header', 'Escape', 'outside'] as const)(
    'resolves false when an external areYouSure decision is dismissed via %s',
    async (route) => {
      renderHarness({ external: true });
      const dialog = await openDecision();

      dismiss(route, dialog);

      await waitFor(() =>
        expect(screen.getByTestId('result').textContent).toBe('false')
      );
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
  );

  it('settles the awaited decision when areYouSure is dismissed', async () => {
    renderHarness({ external: true });
    const dialog = await openDecision();

    dismiss('Escape', dialog);

    await waitFor(() =>
      expect(screen.getByTestId('result').textContent).toBe('false')
    );
  });
});

// A dialog can be removed by the store (`closeAll` from a completion flow) or
// by its host unmounting, without either of its buttons being pressed. The
// awaiting caller must still get an answer — a decline — or it parks forever.
describe('DecisionModal abandonment', () => {
  afterEach(() => {
    act(() => closeAllModals?.());
    closeAllModals = null;
  });

  it('settles a pending decision as declined when the store closes all modals', async () => {
    renderHarness();
    await openDecision();

    act(() => closeAllModals?.());

    await waitFor(() =>
      expect(screen.getByTestId('result').textContent).toBe('false')
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('settles an abandoned areYouSure decision as declined', async () => {
    renderHarness({ external: true });
    await openDecision();

    act(() => closeAllModals?.());

    await waitFor(() =>
      expect(screen.getByTestId('result').textContent).toBe('false')
    );
  });

  it('settles a pending decision as declined when the modal host unmounts', async () => {
    const view = render(
      <div>
        <Harness />
        <ModalManager>
          <DecisionEverywhere />
        </ModalManager>
      </div>
    );
    await openDecision();

    view.rerender(
      <div>
        <Harness />
      </div>
    );

    await waitFor(() =>
      expect(screen.getByTestId('result').textContent).toBe('false')
    );
  });
});
