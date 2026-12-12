import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FormProvider, useForm } from 'react-hook-form';
import { FirstCommentField } from './first-comment.field';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const Harness = () => {
  const form = useForm({ defaultValues: { firstComment: '' } });
  return (
    <FormProvider {...form}>
      <FirstCommentField />
    </FormProvider>
  );
};

describe('FirstCommentField', () => {
  it('has a visible label and keeps the firstComment form binding', () => {
    render(<Harness />);

    expect(screen.getByText('First comment')).toBeTruthy();
    const field = screen.getByLabelText('First comment') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'A first comment' } });
    expect(field.value).toBe('A first comment');
  });
});
