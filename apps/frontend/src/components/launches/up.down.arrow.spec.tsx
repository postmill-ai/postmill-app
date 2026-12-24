import { fireEvent, render, screen } from '@testing-library/react';
import { UpDownArrow } from './up.down.arrow';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/frontend/components/ui/icons', () => ({
  ChevronUpIcon: (): null => null,
}));

describe('UpDownArrow tooltips', () => {
  it('labels both actions with the shared tooltip', () => {
    const onChange = vi.fn();
    render(<UpDownArrow isUp={true} isDown={true} onChange={onChange} />);

    const up = screen.getByRole('button', { name: 'Move up' });
    const down = screen.getByRole('button', { name: 'Move down' });

    for (const [button, label] of [[up, 'Move up'], [down, 'Move down']] as const) {
      expect(button.getAttribute('data-tooltip-id')).toBe('tooltip');
      expect(button.getAttribute('data-tooltip-content')).toBe(label);
    }

    fireEvent.click(up);
    fireEvent.click(down);
    expect(onChange.mock.calls).toEqual([['up'], ['down']]);
  });
});
