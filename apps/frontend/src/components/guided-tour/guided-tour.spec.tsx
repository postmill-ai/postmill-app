import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { GuidedTourDefinition } from './types';

const mockUser = { id: 'user-1' };
let mockHasOpenModals = false;

vi.mock('next/navigation', () => ({
  usePathname: () => '/test',
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => mockUser,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useHasOpenModals: () => mockHasOpenModals,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, params?: Record<string, unknown>) =>
      params
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(params[key]))
        : fallback,
}));

import { GuidedTourProvider, useGuidedTour } from './provider';
import { useGuidedTourRegistration } from './registration';
import { GUIDED_TOUR_STORAGE_PREFIX, parseGuidedTourPreferences } from './preferences';
import { guidedTourSeenId } from './types';

const makeDefinition = (id = 'test-tour'): GuidedTourDefinition => ({
  id,
  path: '/test',
  version: 1,
  steps: [
    {
      id: 'one',
      target: 'test-one',
      titleKey: 'test_one',
      title: 'First step',
      descriptionKey: 'test_one_description',
      description: 'First description',
    },
    {
      id: 'two',
      target: 'test-two',
      titleKey: 'test_two',
      title: 'Second step',
      descriptionKey: 'test_two_description',
      description: 'Second description',
    },
    {
      id: 'three',
      target: 'test-three',
      titleKey: 'test_three',
      title: 'Third step',
      descriptionKey: 'test_three_description',
      description: 'Third description',
    },
  ],
});

const DEFAULT_DEFINITION = makeDefinition();

const ReplayControl = () => {
  const { canReplay, replayTour } = useGuidedTour();
  return (
    <button type="button" disabled={!canReplay} onClick={replayTour}>
      Replay
    </button>
  );
};

const Harness: React.FC<{
  definition?: GuidedTourDefinition;
  enabled?: boolean;
  omitTarget?: string;
  prepareReplay?: () => void;
  onReplayClose?: () => void;
  withPicker?: boolean;
  onCommitPicker?: () => void;
}> = ({
  definition = DEFAULT_DEFINITION,
  enabled = true,
  omitTarget,
  prepareReplay,
  onReplayClose,
  withPicker = false,
  onCommitPicker,
}) => {
  useGuidedTourRegistration({
    definition,
    enabled,
    prepareReplay,
    onReplayClose,
  });
  return (
    <>
      {definition.steps.map(
        (step) =>
          step.target !== omitTarget && (
            <div key={step.id} data-tour={step.target}>
              {step.title}
              {withPicker && step.id === 'one' && (
                <div role="dialog" aria-label="Channels">
                  <input aria-label="Search channels" />
                  <button
                    type="button"
                    data-tour-commit="channels"
                    onClick={onCommitPicker}
                  >
                    Done
                  </button>
                </div>
              )}
            </div>
          )
      )}
      <ReplayControl />
    </>
  );
};

const renderTour = (
  ui: React.ReactNode = <Harness />,
  userId = 'user-1'
) => {
  mockUser.id = userId;
  return render(<GuidedTourProvider>{ui}</GuidedTourProvider>);
};

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

const stored = (userId = 'user-1') =>
  JSON.parse(window.localStorage.getItem(`${GUIDED_TOUR_STORAGE_PREFIX}${userId}`) || '{}');

const rect = {
  x: 100,
  y: 100,
  top: 100,
  left: 100,
  right: 260,
  bottom: 180,
  width: 160,
  height: 80,
  toJSON: () => ({}),
} as DOMRect;

const makeRect = (
  left: number,
  top: number,
  width: number,
  height: number
) =>
  ({
    x: left,
    y: top,
    top,
    left,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  }) as DOMRect;

// The channel picker sits 8px below the target's 80px-tall trigger row and is
// 360x440 — the geometry from the Create Post defect report.
const mockTargetWithPicker = () => {
  const targetRect = makeRect(100, 100, 160, 80);
  const pickerRect = makeRect(100, 188, 360, 440);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      if (this.getAttribute('data-tour') === 'test-one') return targetRect;
      if (
        this.getAttribute('role') === 'dialog' &&
        this.closest('[data-tour="test-one"]')
      ) {
        return pickerRect;
      }
      return rect;
    }
  );
  return pickerRect;
};

let storageData: Record<string, string> = {};
const storageMock = {
  get length() {
    return Object.keys(storageData).length;
  },
  clear: () => {
    storageData = {};
  },
  getItem: (key: string) => storageData[key] ?? null,
  key: (index: number) => Object.keys(storageData)[index] ?? null,
  removeItem: (key: string) => {
    delete storageData[key];
  },
  setItem: (key: string, value: string) => {
    storageData[key] = String(value);
  },
} as Storage;

beforeEach(() => {
  vi.stubGlobal('localStorage', storageMock);
  window.localStorage.clear();
  mockUser.id = 'user-1';
  mockHasOpenModals = false;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1000 });
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({
    matches: media.includes('max-width') && window.innerWidth <= 1025,
    media,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect);
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('guided tour engine', () => {
  it('walks forward and backward and persists completion', async () => {
    const definition = makeDefinition();
    renderTour(<Harness definition={definition} />);
    await screen.findByRole('dialog', { name: 'First step' });

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('dialog', { name: 'Second step' });
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await screen.findByRole('dialog', { name: 'First step' });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('dialog', { name: 'Second step' });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('dialog', { name: 'Third step' });
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(stored().seen).toContain(guidedTourSeenId(definition));
  });

  it('marks Skip as seen and does not auto-start after remount', async () => {
    const definition = makeDefinition();
    const first = renderTour(<Harness definition={definition} />);
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Skip tour' }));
    await waitFor(() => expect(stored().seen).toContain(guidedTourSeenId(definition)));
    first.unmount();

    renderTour(<Harness definition={definition} />);
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('skips missing targets and advances when the active target disappears', async () => {
    renderTour(<Harness omitTarget="test-one" />);
    await screen.findByRole('dialog', { name: 'Second step' });
    expect(screen.getByText('Step 1 of 2')).toBeTruthy();

    const second = document.querySelector<HTMLElement>('[data-tour="test-two"]')!;
    second.style.display = 'none';
    fireEvent(window, new Event('resize'));
    await screen.findByRole('dialog', { name: 'Third step' });
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('suppresses every automatic tour but allows replay when disabled', async () => {
    const firstDefinition = makeDefinition('first-tour');
    const first = renderTour(<Harness definition={firstDefinition} />);
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('checkbox', { name: "Don't show tours again" }));
    fireEvent.click(screen.getByRole('button', { name: 'Skip tour' }));
    await waitFor(() => expect(stored().disabled).toBe(true));
    first.unmount();

    const secondDefinition = makeDefinition('second-tour');
    renderTour(<Harness definition={secondDefinition} />);
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Replay' }));
    await screen.findByRole('dialog', { name: 'First step' });
    expect(stored().disabled).toBe(true);
    expect(stored().seen).toContain(guidedTourSeenId(firstDefinition));
  });

  it('keeps preferences isolated by user', async () => {
    const definition = makeDefinition();
    const view = renderTour(<Harness definition={definition} />);
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Skip tour' }));
    await waitFor(() => expect(stored().seen).toContain(guidedTourSeenId(definition)));

    mockUser.id = 'user-2';
    view.rerender(
      <GuidedTourProvider>
        <Harness definition={definition} />
      </GuidedTourProvider>
    );
    await screen.findByRole('dialog', { name: 'First step' });
    expect(stored('user-2').seen).toContain(guidedTourSeenId(definition));
  });

  it('traps focus, closes with Escape, and restores the opener', async () => {
    renderTour();
    const opener = screen.getByRole('button', { name: 'Replay' });
    opener.focus();
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(document.activeElement).toBe(dialog));

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect((document.activeElement as HTMLButtonElement).textContent).toBe('Next');
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement?.getAttribute('role')).toBe('checkbox');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(opener);
  });

  it('places the step card clear of a picker opened from the spotlighted target', async () => {
    const pickerRect = mockTargetWithPicker();

    renderTour(<Harness withPicker />);
    const dialog = await screen.findByRole('dialog', { name: 'First step' });
    await waitFor(() => expect(dialog.style.top).not.toBe(''));

    // The card must not paint over the open picker: it has to clear the
    // picker's bottom edge (the card is 80px tall in this mocked layout).
    expect(parseFloat(dialog.style.top)).toBeGreaterThanOrEqual(
      pickerRect.bottom + 18
    );
  });

  it('re-places the card when the picker opens after the tour started', async () => {
    const pickerRect = mockTargetWithPicker();

    const view = renderTour(<Harness />);
    const dialog = await screen.findByRole('dialog', { name: 'First step' });
    await waitFor(() => expect(dialog.style.top).not.toBe(''));
    const before = parseFloat(dialog.style.top);
    expect(before).toBeLessThan(pickerRect.bottom);

    view.rerender(
      <GuidedTourProvider>
        <Harness withPicker />
      </GuidedTourProvider>
    );
    await waitFor(() =>
      expect(parseFloat(dialog.style.top)).toBeGreaterThanOrEqual(
        pickerRect.bottom + 18
      )
    );
  });

  it('keeps a picker opened from the target inside the keyboard focus scope', async () => {
    renderTour(<Harness withPicker />);
    const dialog = await screen.findByRole('dialog', { name: 'First step' });
    await waitFor(() => expect(document.activeElement).toBe(dialog));

    const search = screen.getByRole('textbox', { name: 'Search channels' });
    const done = screen.getByRole('button', { name: 'Done' });

    screen.getByRole('button', { name: 'Next' }).focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(search);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(done);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement?.getAttribute('role')).toBe('checkbox');
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(done);
  });

  it('commits a dialog opened from the departing step before advancing', async () => {
    const commitPicker = vi.fn();
    renderTour(<Harness withPicker onCommitPicker={commitPicker} />);
    await screen.findByRole('dialog', { name: 'First step' });

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    expect(commitPicker).toHaveBeenCalledTimes(1);
    await screen.findByRole('dialog', { name: 'Second step' });
  });

  it('does not start over a modal and closes if one opens', async () => {
    mockHasOpenModals = true;
    const view = renderTour();
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();

    mockHasOpenModals = false;
    view.rerender(
      <GuidedTourProvider>
        <Harness />
      </GuidedTourProvider>
    );
    await screen.findByRole('dialog');
    mockHasOpenModals = true;
    view.rerender(
      <GuidedTourProvider>
        <Harness />
      </GuidedTourProvider>
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('suppresses automatic display at 800px but permits adaptive replay', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });
    renderTour();
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Replay' }));
    await screen.findByRole('dialog', { name: 'First step' });
  });

  it('does not auto-start before stored seen state has loaded', async () => {
    const definition = makeDefinition();
    window.localStorage.setItem(
      `${GUIDED_TOUR_STORAGE_PREFIX}user-1`,
      JSON.stringify({ disabled: false, seen: [guidedTourSeenId(definition)] })
    );
    renderTour(<Harness definition={definition} />);
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('runs replay preparation and cleanup for page-specific review modes', async () => {
    const prepareReplay = vi.fn();
    const onReplayClose = vi.fn();
    const definition = makeDefinition();
    window.localStorage.setItem(
      `${GUIDED_TOUR_STORAGE_PREFIX}user-1`,
      JSON.stringify({ disabled: true, seen: [] })
    );
    renderTour(
      <Harness
        definition={definition}
        enabled={false}
        prepareReplay={prepareReplay}
        onReplayClose={onReplayClose}
      />
    );
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Replay' }));
    await screen.findByRole('dialog');
    expect(prepareReplay).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Skip tour' }));
    await waitFor(() => expect(onReplayClose).toHaveBeenCalledTimes(1));
  });
});

describe('guided tour preference parsing', () => {
  it('falls back safely and filters malformed values', () => {
    expect(parseGuidedTourPreferences('{broken')).toEqual({ disabled: false, seen: [] });
    expect(
      parseGuidedTourPreferences(
        JSON.stringify({ disabled: 'yes', seen: ['valid', 1, null] })
      )
    ).toEqual({ disabled: false, seen: ['valid'] });
  });
});
