import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { FC, useEffect, useState } from 'react';

const mockT = vi.fn((_key: string, fallback?: string) => fallback ?? _key);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

vi.mock('@postmill-ai/react/translation/i18next', () => ({
  default: { t: (_key: string, fallback?: string) => fallback ?? _key },
}));

import {
  DecisionModal,
  ModalManager,
  useModals,
  usePromptModal,
} from '@postmill-ai/frontend/components/layout/new-modal';

// `usePromptModal` is the app's replacement for the native `prompt()`. The
// contract that matters to callers is the resolved value: a trimmed string on
// submit (including `''`) versus `null` on cancel/dismiss — both Tiptap link
// buttons branch on exactly that distinction to tell "clear the link" from
// "leave the link alone".
let closeAllModals: (() => void) | null = null;

const Harness: FC<{ initialValue?: string; maxLength?: number }> = ({ initialValue = '', maxLength }) => {
  const prompt = usePromptModal();
  const { closeAll } = useModals();
  // `undefined` = not resolved yet; JSON keeps null/'' distinguishable in the DOM.
  const [result, setResult] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    closeAllModals = closeAll;
    return () => {
      closeAllModals = null;
    };
  }, [closeAll]);
  return (
    <div>
      <button
        type="button"
        onClick={async () => setResult(await prompt.open({ initialValue, label: 'Format name', maxLength }))}
      >
        open
      </button>
      {result !== undefined && (
        <span data-testid="result">{JSON.stringify(result)}</span>
      )}
    </div>
  );
};

const renderHarness = (initialValue?: string, maxLength?: number) =>
  render(
    <ModalManager>
      <Harness initialValue={initialValue} maxLength={maxLength} />
    </ModalManager>
  );

const openPrompt = async () => {
  fireEvent.click(screen.getByText('open'));
  return waitFor(() => screen.getByRole('dialog'));
};

describe('DecisionModal', () => {
  it('preserves line breaks in the description', () => {
    const description = '"First line\nsecond line"\n\nThe main post stays.';
    render(
      <ModalManager>
        <DecisionModal
          description={description}
          approveLabel="Delete comment"
          cancelLabel="Cancel"
          onlyApprove={false}
          approveDanger={false}
          resolution={vi.fn()}
        />
      </ModalManager>
    );

    const descriptionElement = screen.getByText(
      (_content, element) => element?.textContent === description
    );
    expect(descriptionElement.classList.contains('whitespace-pre-line')).toBe(
      true
    );
  });
});

describe('usePromptModal', () => {
  afterEach(() => {
    // The modal store is module-level zustand state — leaving a modal mounted
    // would leak the dialog into the next test.
    const close = screen
      .queryAllByRole('dialog')
      .map((d) => d.querySelector<HTMLButtonElement>('.mantine-Modal-close'));
    close.forEach((b) => b?.click());
  });

  it('resolves the trimmed value on submit', async () => {
    renderHarness();
    await openPrompt();

    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: '  https://example.com  ' },
    });
    fireEvent.click(screen.getByText('OK'));

    await waitFor(() =>
      expect(screen.getByTestId('result').textContent).toBe(
        '"https://example.com"'
      )
    );
  });

  it('resolves an empty string when submitted empty, not null', async () => {
    // Load-bearing: callers treat '' as "unset the link" and null as "abort".
    renderHarness('https://example.com');
    await openPrompt();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
    fireEvent.click(screen.getByText('OK'));

    await waitFor(() =>
      expect(screen.getByTestId('result').textContent).toBe('""')
    );
  });

  it('prefills initialValue and submits on Enter', async () => {
    renderHarness('https://prefilled.example');
    await openPrompt();

    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('https://prefilled.example');

    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() =>
      expect(screen.getByTestId('result').textContent).toBe(
        '"https://prefilled.example"'
      )
    );
  });

  it('resolves null when cancelled', async () => {
    renderHarness('https://example.com');
    await openPrompt();

    fireEvent.click(screen.getByText('Cancel'));

    await waitFor(() =>
      expect(screen.getByTestId('result').textContent).toBe('null')
    );
  });

  it('resolves null when dismissed via the close button', async () => {
    renderHarness('https://example.com');
    const dialog = await openPrompt();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));

    await waitFor(() =>
      expect(screen.getByTestId('result').textContent).toBe('null')
    );
  });

  it('gives the header close control an accessible name', async () => {
    renderHarness();
    const dialog = await openPrompt();

    const close = within(dialog).getByRole('button', { name: 'Close' });
    expect(close.tagName).toBe('BUTTON');
    close.focus();
    expect(document.activeElement).toBe(close);
  });

  it('resolves null when dismissed with Escape while the input is focused', async () => {
    renderHarness('https://example.com');
    await openPrompt();

    const input = screen.getByRole('textbox');
    input.focus();
    fireEvent.keyDown(input, { key: 'Escape', code: 'Escape' });

    await waitFor(() =>
      expect(screen.getByTestId('result').textContent).toBe('null')
    );
  });

  it('gives the input its visible label as an accessible name', async () => {
    renderHarness('Custom size');
    await openPrompt();

    expect(screen.getByRole('textbox', { name: 'Format name' })).toBeTruthy();
  });

  it('passes a caller-supplied maximum length to the input', async () => {
    renderHarness('', 200);
    await openPrompt();

    expect(screen.getByRole('textbox', { name: 'Format name' })).toHaveProperty('maxLength', 200);
  });
});

// A prompt can be removed by the store (`closeAll` from a completion flow) or
// by its host unmounting, without Submit or Cancel being pressed. The awaiting
// caller must still resolve with null rather than staying parked forever.
describe('usePromptModal abandonment', () => {
  afterEach(() => {
    act(() => closeAllModals?.());
    closeAllModals = null;
  });

  it('resolves null when the store closes all modals', async () => {
    renderHarness('https://example.com');
    await openPrompt();

    act(() => closeAllModals?.());

    await waitFor(() =>
      expect(screen.getByTestId('result').textContent).toBe('null')
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('resolves null when the modal host unmounts', async () => {
    const view = render(
      <div>
        <Harness />
        <ModalManager>{null}</ModalManager>
      </div>
    );
    await openPrompt();

    view.rerender(
      <div>
        <Harness />
      </div>
    );

    await waitFor(() =>
      expect(screen.getByTestId('result').textContent).toBe('null')
    );
  });
});

const AskCloseHarness: FC<{ askClose: () => boolean }> = ({ askClose }) => {
  const { openModal, closeAll } = useModals();
  useEffect(() => {
    closeAllModals = closeAll;
    return () => {
      closeAllModals = null;
    };
  }, [closeAll]);

  return (
    <button
      type="button"
      onClick={() => openModal({
        title: 'Guarded modal',
        askClose,
        children: (close) => <button type="button" onClick={close}>Cancel</button>,
      })}
    >
      open guarded
    </button>
  );
};

const openGuardedModal = async (askClose: () => boolean) => {
  render(
    <ModalManager>
      <AskCloseHarness askClose={askClose} />
    </ModalManager>
  );
  fireEvent.click(screen.getByRole('button', { name: 'open guarded' }));
  return screen.findByRole('dialog', { name: 'Guarded modal' });
};

const triggerGuardedClose = (
  route: 'header' | 'Cancel' | 'Escape' | 'outside',
  dialog: HTMLElement
) => {
  if (route === 'header') {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  } else if (route === 'Cancel') {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  } else if (route === 'Escape') {
    fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' });
  } else {
    fireEvent.click(dialog);
  }
};

describe('askClose callbacks', () => {
  afterEach(() => {
    act(() => closeAllModals?.());
  });

  it.each(['header', 'Cancel', 'Escape', 'outside'] as const)(
    'evaluates the callback for %s close',
    async (route) => {
      const askClose = vi.fn(() => false);
      const dialog = await openGuardedModal(askClose);

      triggerGuardedClose(route, dialog);

      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Guarded modal' })).toBeNull());
      expect(askClose).toHaveBeenCalledTimes(1);
    }
  );

  it('reads the latest callback result on every close attempt', async () => {
    let dirty = false;
    const askClose = vi.fn(() => dirty);
    const dialog = await openGuardedModal(askClose);

    dirty = true;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    const confirmation = await screen.findByRole('dialog', { name: 'Are you sure?' });
    fireEvent.click(within(confirmation).getByRole('button', { name: 'No' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Are you sure?' })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Guarded modal' })).toBeTruthy();

    dirty = false;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Guarded modal' })).toBeNull());
    expect(askClose).toHaveBeenCalledTimes(2);
  });
});

let closeEscapeHandledModals: (() => void) | null = null;

// A control inside the modal (autocomplete, dropdown) that handles Escape
// itself typically calls preventDefault() without stopPropagation(). One
// keypress must not close both the control and the whole modal.
const EscapeHandledHarness: FC<{ mode: 'preventDefault' | 'stopPropagation' }> = ({ mode }) => {
  const { openModal, closeAll } = useModals();
  useEffect(() => {
    closeEscapeHandledModals = closeAll;
    return () => {
      closeEscapeHandledModals = null;
    };
  }, [closeAll]);

  return (
    <button
      type="button"
      onClick={() => openModal({
        title: 'Autocomplete modal',
        children: (
          <input
            aria-label="Search"
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              if (mode === 'preventDefault') {
                e.preventDefault();
              } else {
                e.stopPropagation();
              }
            }}
          />
        ),
      })}
    >
      open {mode}
    </button>
  );
};

describe('Escape handled by a control inside the modal', () => {
  afterEach(() => {
    act(() => closeEscapeHandledModals?.());
  });

  it.each(['preventDefault', 'stopPropagation'] as const)(
    'keeps the modal open when the focused input handles Escape via %s',
    async (mode) => {
      render(
        <ModalManager>
          <EscapeHandledHarness mode={mode} />
        </ModalManager>
      );
      fireEvent.click(screen.getByRole('button', { name: `open ${mode}` }));
      const dialog = await screen.findByRole('dialog', { name: 'Autocomplete modal' });

      const input = within(dialog).getByRole('textbox', { name: 'Search' });
      input.focus();
      fireEvent.keyDown(input, { key: 'Escape', code: 'Escape' });

      expect(screen.getByRole('dialog', { name: 'Autocomplete modal' })).toBeTruthy();
    }
  );
});
