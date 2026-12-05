import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { Checkbox } from '@postmill-ai/react/form/checkbox';

afterEach(cleanup);

const FormHarness = ({ onChange }: { onChange?: (event: unknown) => void }) => {
  const form = useForm({ defaultValues: { flag: false } });
  return (
    <FormProvider {...form}>
      <Checkbox name="flag" label="Enable flag" onChange={onChange} />
    </FormProvider>
  );
};

describe('Checkbox (shared)', () => {
  it('exposes checkbox semantics with an accessible name from its label', () => {
    render(<Checkbox disableForm name="agree" checked={false} label="Accept terms" onChange={vi.fn()} />);
    const box = screen.getByRole('checkbox', { name: 'Accept terms' });
    expect(box.getAttribute('aria-checked')).toBe('false');
    expect(box.getAttribute('tabindex')).toBe('0');
  });

  it('reflects the checked state through aria-checked and the check mark', () => {
    const { rerender } = render(<Checkbox disableForm name="agree" checked={false} label="Accept terms" onChange={vi.fn()} />);
    expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('false');
    rerender(<Checkbox disableForm name="agree" checked={true} label="Accept terms" onChange={vi.fn()} />);
    expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('true');
  });

  it('toggles on click, Space and Enter through the same onChange contract', () => {
    const onChange = vi.fn();
    render(<Checkbox disableForm name="agree" checked={false} label="Accept terms" onChange={onChange} />);
    const box = screen.getByRole('checkbox', { name: 'Accept terms' });
    fireEvent.click(box);
    fireEvent.keyDown(box, { key: ' ' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith({ target: { name: 'agree', value: true } });
  });

  it('ignores keys that do not activate a checkbox', () => {
    const onChange = vi.fn();
    render(<Checkbox disableForm name="agree" checked={false} label="Accept terms" onChange={onChange} />);
    fireEvent.keyDown(screen.getByRole('checkbox'), { key: 'a' });
    fireEvent.keyDown(screen.getByRole('checkbox'), { key: 'Tab' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('toggles when the label text is clicked', () => {
    const onChange = vi.fn();
    render(<Checkbox disableForm name="agree" checked={false} label="Accept terms" onChange={onChange} />);
    fireEvent.click(screen.getByText('Accept terms'));
    expect(onChange).toHaveBeenCalledWith({ target: { name: 'agree', value: true } });
  });

  it('does not toggle when disabled', () => {
    const onChange = vi.fn();
    render(<Checkbox disableForm disabled name="agree" checked={false} label="Accept terms" onChange={onChange} />);
    const box = screen.getByRole('checkbox', { name: 'Accept terms' });
    expect(box.getAttribute('aria-disabled')).toBe('true');
    expect(box.getAttribute('tabindex')).toBe('-1');
    fireEvent.click(box);
    fireEvent.keyDown(box, { key: ' ' });
    fireEvent.click(screen.getByText('Accept terms'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('drives a react-hook-form field through the register path', () => {
    render(<FormHarness />);
    const box = screen.getByRole('checkbox', { name: 'Enable flag' });
    expect(box.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(box);
    expect(box.getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(box, { key: ' ' });
    expect(box.getAttribute('aria-checked')).toBe('false');
  });
});
