import { fireEvent, render, screen } from '@testing-library/react';
import { RepeatComponent } from './repeat.component';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () =>
    (_key: string, fallback: string, params?: Record<string, string>) =>
      Object.entries(params || {}).reduce(
        (text, [name, value]) => text.replaceAll(`{{${name}}}`, value),
        fallback
      ),
}));

vi.mock('@mantine/hooks', () => ({
  useClickOutside: () => ({ current: null }),
}));

vi.mock('@postmill-ai/frontend/components/ui/icons', () => ({
  RepeatIcon: () => null,
  DropdownArrowIcon: () => null,
}));

describe('RepeatComponent copy', () => {
  it('shows a label and current value without trailing dots', () => {
    const { rerender } = render(
      <RepeatComponent repeat={null} onChange={vi.fn()} />
    );

    expect(screen.getByText('Repeat: Never')).toBeTruthy();

    rerender(<RepeatComponent repeat={7} onChange={vi.fn()} />);
    expect(screen.getByText('Repeat: Week')).toBeTruthy();
    expect(screen.queryByText(/\.\.\./)).toBeNull();
  });

  it('preserves interval selection behavior', () => {
    const onChange = vi.fn();
    render(<RepeatComponent repeat={null} onChange={onChange} />);

    fireEvent.click(screen.getByText('Repeat: Never'));
    fireEvent.click(screen.getByText('Week'));

    expect(onChange).toHaveBeenCalledWith(7);
  });
});
