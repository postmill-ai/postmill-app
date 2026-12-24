import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { FormProvider, useForm } from 'react-hook-form';

const picker = vi.hoisted(() => ({
  open: vi.fn(),
  onSelect: undefined as undefined | ((item: { fileId?: string; url: string }) => void),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: (options: { onSelect: typeof picker.onSelect }) => {
    picker.onSelect = options.onSelect;
    return { open: picker.open, element: null as null };
  },
}));

import { ProfileComponent } from './profile.component';

const Harness = () => {
  const form = useForm({ defaultValues: { fullname: 'Maya Lindqvist', lastName: '', picture: undefined } });
  return (
    <FormProvider {...form}>
      <ProfileComponent form={form} />
    </FormProvider>
  );
};

afterEach(() => {
  cleanup();
  picker.open.mockReset();
  picker.onSelect = undefined;
});

describe('ProfileComponent', () => {
  it('asks for one name, like sign-up, instead of "Full Name" plus "Last Name"', () => {
    render(<Harness />);

    expect(screen.getByRole('textbox', { name: 'Name' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Last Name' })).toBeNull();
  });

  it('lets the user choose a profile picture instead of pointing elsewhere', () => {
    render(<Harness />);

    fireEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    expect(picker.open).toHaveBeenCalled();

    act(() => picker.onSelect?.({ fileId: 'file-1', url: 'https://cdn.example/me.png' }));
    // The chosen picture replaces the initials preview and is saved with the form.
    expect(document.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example/me.png');
  });
});
