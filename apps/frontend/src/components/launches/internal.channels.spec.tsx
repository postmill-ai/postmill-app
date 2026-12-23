import React from 'react';
import { render, waitFor } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { describe, expect, it, vi } from 'vitest';
import { InternalChannels } from './internal.channels';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/form/slider', () => ({
  Slider: () => null,
}));

const plug = (identifier: string) => ({
  identifier,
  title: identifier,
  description: identifier,
  pickIntegration: [],
  fields: [],
});

const Harness = ({
  plugs,
  onReady,
}: {
  plugs: ReturnType<typeof plug>[];
  onReady: () => void;
}) => {
  const form = useForm();
  return (
    <FormProvider {...form}>
      <InternalChannels plugs={plugs} onReady={onReady} />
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
});
