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

const savedCanonical = 'https://blog.example.com/saved-post';
const date = dayjs('2026-12-23T12:00:00Z');

const CanonicalHarness = ({
  selector,
  pickerDate = date,
  cache,
}: {
  selector?: (date: dayjs.Dayjs) => Promise<string | null>;
  pickerDate?: dayjs.Dayjs;
  cache?: Map<unknown, unknown>;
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
        <ShowPostSelector />
      </FormProvider>
    </SWRConfig>
  );
};

const openPicker = async (container: HTMLElement) => {
  await act(async () => {
    fireEvent.click(container.querySelector('svg.cursor-pointer')!);
  });
};

describe('Canonical post selector', () => {
  beforeEach(() => {
    mocks.fetch.mockResolvedValue({
      json: vi.fn().mockResolvedValue([]),
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows a loading state while earlier posts load', async () => {
    mocks.fetch.mockImplementation(() => new Promise(() => {}));
    const { container } = render(<CanonicalHarness />);

    await openPicker(container);

    expect(await screen.findByText('Loading…')).toBeTruthy();
  });

  it('shows an empty state when there are no earlier posts', async () => {
    const { container } = render(<CanonicalHarness />);

    await openPicker(container);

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
    const { container } = render(<CanonicalHarness />);

    await openPicker(container);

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
    const { container } = render(<CanonicalHarness />);

    await openPicker(container);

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

  it('keeps the saved canonical value and a clean form when cancelled', async () => {
    const { container } = render(<CanonicalHarness />);
    const input = screen.getByRole('textbox') as HTMLInputElement;

    expect(input.value).toBe(savedCanonical);
    expect(screen.getByTestId('dirty').textContent).toBe('false');

    await openPicker(container);
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }));

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    });
    expect(input.value).toBe(savedCanonical);
    expect(screen.getByTestId('dirty').textContent).toBe('false');
  });

  it('writes a selected post and marks the field dirty', async () => {
    mocks.fetch.mockResolvedValue({
      json: vi.fn().mockResolvedValue([
        {
          id: 'post-1',
          content: 'Selected post',
          state: 'PUBLISHED',
          integration: {
            name: 'Engineering blog',
            type: 'article',
            picture: 'https://cdn.example.com/avatar.png',
            providerIdentifier: 'devto',
          },
        },
      ]),
    });
    const { container } = render(<CanonicalHarness />);

    await openPicker(container);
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
    const { container } = render(
      <CanonicalHarness selector={() => Promise.resolve('')} />,
    );

    await openPicker(container);

    await waitFor(() => {
      expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
    });
    expect(screen.getByTestId('dirty').textContent).toBe('true');
  });
});
