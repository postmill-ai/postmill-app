import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { describe, expect, it, vi } from 'vitest';
import { InternalChannels } from './internal.channels';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/form/slider', () => ({
  Slider: (): null => null,
}));

const plug = (identifier: string) => ({
  identifier,
  title: identifier,
  description: identifier,
  pickIntegration: [] as never[],
  fields: [] as never[],
});

const Harness = ({
  plugs,
  onReady,
  omittedSavedPlugs = [],
  onRemoveSavedPlug,
}: {
  plugs: ReturnType<typeof plug>[];
  onReady: () => void;
  omittedSavedPlugs?: {
    identifier: string;
    title?: string;
    values: Record<string, unknown>;
  }[];
  onRemoveSavedPlug?: (identifier: string) => void;
}) => {
  const form = useForm();
  return (
    <FormProvider {...form}>
      <InternalChannels
        plugs={plugs}
        onReady={onReady}
        omittedSavedPlugs={omittedSavedPlugs}
        onRemoveSavedPlug={onRemoveSavedPlug}
      />
    </FormProvider>
  );
};

describe('InternalChannels readiness', () => {
  it('becomes ready when revalidation replaces the plug identifiers', async () => {
    const onReady = vi.fn();
    const view = render(<Harness plugs={[plug('plug-a')]} onReady={onReady} />);
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));

    onReady.mockClear();
    view.rerender(<Harness plugs={[plug('plug-b')]} onReady={onReady} />);

    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
  });

  it('shows omitted saved settings read-only and offers removal', async () => {
    const onReady = vi.fn();
    const onRemove = vi.fn();
    render(
      <Harness
        plugs={[]}
        onReady={onReady}
        omittedSavedPlugs={[
          {
            identifier: 'saved',
            title: 'Saved automation',
            values: {
              'plug--saved--active': true,
              'plug--saved--delay': '3600000',
              'plug--saved--integrations': [{ id: 'channel-1' }],
              'plug--saved--post_message': 'Thanks!',
            },
          },
        ]}
        onRemoveSavedPlug={onRemove}
      />
    );

    const card = await screen.findByTestId('omitted-plug-saved');
    expect(card.textContent).toContain('Saved automation');
    expect(card.textContent).toContain('Delay');
    expect(card.textContent).toContain('1 hour');
    expect(card.textContent).toContain('Accounts that will engage');
    const rows = [...card.querySelectorAll('dl > div')].map((row) => ({
      label: row.querySelector('dt')?.textContent,
      value: row.querySelector('dd')?.textContent,
    }));
    expect(rows).toContainEqual({ label: 'Active', value: 'On' });
    expect(rows).toContainEqual({
      label: 'Accounts that will engage:',
      value: '1',
    });
    expect(rows).toContainEqual({ label: 'post message', value: 'Thanks!' });
    expect(card.textContent).not.toContain('3600000');
    expect(card.textContent).not.toContain('channel-1');
    expect(card.querySelector('input, textarea, select')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove from post' }));
    expect(onRemove).toHaveBeenCalledWith('saved');
  });
});
