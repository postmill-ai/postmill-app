import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { SWRConfig } from 'swr';
import dayjs from 'dayjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Canonical } from '@postmill-ai/react/form/canonical';
import {
  ModalManager,
  useModals,
} from '@postmill-ai/frontend/components/layout/new-modal';
import { ShowPostSelector, useShowPostSelector } from './post.url.selector';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('next/image', () => ({
  default: ({
    priority: _priority,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { priority?: boolean }) => (
    <img alt="" {...props} />
  ),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (key: string, fallback: string, params?: Record<string, string | number>) =>
      Object.entries(params || {}).reduce(
        (text, [name, value]) => text.replaceAll(`{{${name}}}`, String(value)),
        fallback || key,
      ),
}));

Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
  configurable: true,
  get() {
    return this.parentElement;
  },
});

const savedCanonical = 'https://blog.example.com/saved-post';
const date = dayjs('2026-12-23T12:00:00Z');

const CanonicalHarness = ({
  selector,
  pickerDate = date,
  cache,
  includeSelector = true,
}: {
  selector?: (date: dayjs.Dayjs) => Promise<string | null>;
  pickerDate?: dayjs.Dayjs;
  cache?: Map<unknown, unknown>;
  includeSelector?: boolean;
}) => {
  const form = useForm({ defaultValues: { canonical: savedCanonical } });
  const defaultSelector = useShowPostSelector(pickerDate);

  return (
    <SWRConfig value={{ provider: () => cache ?? new Map(), dedupingInterval: 0 }}>
      <FormProvider {...form}>
        <Canonical
          date={pickerDate}
          label="Canonical Link"
          name="canonical"
          postSelector={selector ?? defaultSelector}
        />
        <output data-testid="dirty">{String(form.formState.isDirty)}</output>
        {includeSelector && <ShowPostSelector />}
      </FormProvider>
    </SWRConfig>
  );
};

const ParentModalHarness = () => {
  const { openModal, closeAll } = useModals();
  return (
    <>
      <button
        type="button"
        onClick={() =>
          openModal({
            title: 'Composer',
            ariaLabel: 'Composer',
            removeLayout: true,
            children: <CanonicalHarness includeSelector={false} />,
          })
        }
      >
        Open composer
      </button>
      <button type="button" onClick={closeAll}>
        Reset modals
      </button>
      <ShowPostSelector />
    </>
  );
};

const openPicker = async () => {
  const trigger = screen.getByRole('button', { name: 'Select post' });
  trigger.focus();
  await act(async () => {
    fireEvent.click(trigger);
  });
  return trigger;
};

const post = {
  id: 'post-1',
  content: 'Selected post',
  state: 'PUBLISHED',
  integration: {
    name: 'Engineering blog',
    type: 'article',
    picture: 'https://cdn.example.com/avatar.png',
    providerIdentifier: 'devto',
  },
};

describe('Canonical post selector', () => {
  beforeEach(() => {
    mocks.fetch.mockResolvedValue({
      json: vi.fn().mockResolvedValue([]),
    });
  });

  afterEach(() => {
    const reset = screen.queryByRole('button', { name: 'Reset modals' });
    if (reset) fireEvent.click(reset);
    cleanup();
    vi.clearAllMocks();
  });

  it('shows a loading state while earlier posts load', async () => {
    mocks.fetch.mockImplementation(() => new Promise(() => {}));
    render(<CanonicalHarness />);

    await openPicker();

    expect(await screen.findByText('Loading…')).toBeTruthy();
  });

  it('shows an empty state when there are no earlier posts', async () => {
    render(<CanonicalHarness />);

    await openPicker();

    expect(
      await screen.findByText(
        `No posts before ${date.format('DD/MM/YYYY HH:mm:ss')}`,
      ),
    ).toBeTruthy();
  });

  it('loads a new date without showing posts from the previous date', async () => {
    const nextDate = date.add(1, 'day');
    const firstDatePost = {
      id: 'first-date-post',
      content: 'First date post',
      state: 'PUBLISHED',
      integration: {
        name: 'First date blog',
        type: 'article',
        picture: 'https://cdn.example.com/avatar.png',
        providerIdentifier: 'devto',
      },
    };
    mocks.fetch.mockImplementation((url: string) => {
      if (url.includes(date.utc().format('YYYY-MM-DDTHH:mm:00'))) {
        return Promise.resolve({ json: vi.fn().mockResolvedValue([firstDatePost]) });
      }
      return new Promise(() => {});
    });
    const cache = new Map<unknown, unknown>();
    const { container, rerender } = render(
      <CanonicalHarness pickerDate={date} cache={cache} />,
    );

    await openPicker(container);
    expect(
      await screen.findByRole('button', { name: /First date blog/ }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    });
    rerender(<CanonicalHarness pickerDate={nextDate} cache={cache} />);

    await openPicker(container);

    expect(await screen.findByText('Loading…')).toBeTruthy();
    expect(mocks.fetch).toHaveBeenCalledWith(
      `/posts/old?date=${nextDate.utc().format('YYYY-MM-DDTHH:mm:00')}`,
      expect.anything(),
    );
    expect(screen.queryByRole('button', { name: /First date blog/ })).toBeNull();
  });

  it('shows an error when the earlier-posts request fails', async () => {
    mocks.fetch.mockRejectedValue(new Error('Network unavailable'));
    render(<CanonicalHarness />);

    await openPicker();

    expect((await screen.findByRole('alert')).textContent).toBe(
      "Couldn't load earlier posts",
    );
  });

  it('shows only loading when reopened after a failed request', async () => {
    mocks.fetch.mockRejectedValueOnce(new Error('Network unavailable'));
    const { container } = render(<CanonicalHarness />);

    await openPicker(container);
    expect((await screen.findByRole('alert')).textContent).toBe(
      "Couldn't load earlier posts",
    );
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    });
    mocks.fetch.mockImplementation(() => new Promise(() => {}));

    await openPicker(container);

    expect(await screen.findByText('Loading…')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows an error when the earlier-posts response is not an array', async () => {
    mocks.fetch.mockResolvedValue({
      json: vi.fn().mockResolvedValue({
        statusCode: 500,
        message: 'Internal server error',
      }),
    });
    render(<CanonicalHarness />);

    await openPicker();

    expect((await screen.findByRole('alert')).textContent).toBe(
      "Couldn't load earlier posts",
    );
  });

  it('shows only loading when reopened after a non-array response', async () => {
    mocks.fetch.mockResolvedValueOnce({
      json: vi.fn().mockResolvedValue({
        statusCode: 500,
        message: 'Internal server error',
      }),
    });
    const { container } = render(<CanonicalHarness />);

    await openPicker(container);
    expect((await screen.findByRole('alert')).textContent).toBe(
      "Couldn't load earlier posts",
    );
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    });
    mocks.fetch.mockImplementation(() => new Promise(() => {}));

    await openPicker(container);

    expect(await screen.findByText('Loading…')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the saved value and restores the keyboard trigger when Escape cancels', async () => {
    render(<CanonicalHarness />);
    const input = screen.getByRole('textbox') as HTMLInputElement;

    expect(input.value).toBe(savedCanonical);
    expect(screen.getByTestId('dirty').textContent).toBe('false');

    const trigger = await openPicker();
    expect(trigger.tagName).toBe('BUTTON');
    const dialog = await screen.findByRole('dialog', {
      name: /Select Post Before/,
    });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Close' }),
    );

    fireEvent.keyDown(document.activeElement!, { key: 'Escape', code: 'Escape' });

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(input.value).toBe(savedCanonical);
    expect(screen.getByTestId('dirty').textContent).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it.each(['focused button', 'body'])(
    'closes only the picker on Escape from a %s inside a parent modal',
    async (focusTarget) => {
      render(
        <ModalManager>
          <ParentModalHarness />
        </ModalManager>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Reset modals' }));
      fireEvent.click(screen.getByRole('button', { name: 'Open composer' }));
      expect(screen.getByRole('dialog', { name: 'Composer' })).toBeTruthy();

      await openPicker();
      expect(
        screen.getByRole('dialog', { name: /Select Post Before/ }),
      ).toBeTruthy();

      if (focusTarget === 'body') {
        (document.activeElement as HTMLElement | null)?.blur();
        expect(document.activeElement).toBe(document.body);
      }
      fireEvent.keyDown(document.activeElement!, { key: 'Escape', code: 'Escape' });

      await waitFor(() => {
        expect(
          screen.queryByRole('dialog', { name: /Select Post Before/ }),
        ).toBeNull();
      });
      expect(screen.getByRole('dialog', { name: 'Composer' })).toBeTruthy();
      expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(
        savedCanonical,
      );
      expect(screen.getByTestId('dirty').textContent).toBe('false');
    },
  );

  it('wraps Tab and Shift+Tab between the first and last controls', async () => {
    mocks.fetch.mockResolvedValue({
      json: vi.fn().mockResolvedValue([post]),
    });
    render(<CanonicalHarness />);
    await openPicker();

    const close = screen.getByRole('button', { name: 'Close' });
    const selectedPost = await screen.findByRole('button', {
      name: /Engineering blog/,
    });
    expect(document.activeElement).toBe(close);

    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(selectedPost);

    fireEvent.keyDown(selectedPost, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
  });

  it('cancels without a form write when the backdrop is clicked', async () => {
    render(<CanonicalHarness />);
    const trigger = await openPicker();
    const dialog = await screen.findByRole('dialog');

    fireEvent.mouseDown(dialog);
    fireEvent.click(dialog);

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(
      savedCanonical,
    );
    expect(screen.getByTestId('dirty').textContent).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('does not cancel when a drag from the panel ends on the backdrop', async () => {
    render(<CanonicalHarness />);
    await openPicker();
    const dialog = await screen.findByRole('dialog');

    fireEvent.mouseDown(screen.getByText(/Select Post Before/));
    fireEvent.click(dialog);

    expect(screen.getByRole('dialog')).toBe(dialog);
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(
      savedCanonical,
    );
    expect(screen.getByTestId('dirty').textContent).toBe('false');
  });

  it('writes a selected post and marks the field dirty', async () => {
    mocks.fetch.mockResolvedValue({
      json: vi.fn().mockResolvedValue([post]),
    });
    render(<CanonicalHarness />);

    await openPicker();
    fireEvent.click(
      await screen.findByRole('button', { name: /Engineering blog/ }),
    );

    await waitFor(() => {
      expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(
        '(post:post-1)',
      );
    });
    expect(screen.getByTestId('dirty').textContent).toBe('true');
  });

  it('still writes an explicit empty selection', async () => {
    render(<CanonicalHarness selector={() => Promise.resolve('')} />);

    await openPicker();

    await waitFor(() => {
      expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
    });
    expect(screen.getByTestId('dirty').textContent).toBe('true');
  });
});
