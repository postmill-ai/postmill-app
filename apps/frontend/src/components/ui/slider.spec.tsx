import { fireEvent, render, screen } from '@testing-library/react';
import { Slider } from '@postmill-ai/react/form/slider';

describe('Slider', () => {
  it('renders a focusable switch with an accessible name and state', () => {
    const onChange = vi.fn();
    render(
      <Slider
        value="off"
        onChange={onChange}
        ariaLabel="Auto post rule: Morning digest"
      />
    );

    const control = screen.getByRole('switch', {
      name: 'Auto post rule: Morning digest',
    });
    expect(control.getAttribute('aria-checked')).toBe('false');
    expect(control.getAttribute('tabindex')).toBe('0');

    control.focus();
    expect(document.activeElement).toBe(control);
  });

  it('toggles with Enter and Space', () => {
    const onChange = vi.fn();
    render(<Slider value="off" onChange={onChange} ariaLabel="Use this brand voice" />);
    const control = screen.getByRole('switch', { name: 'Use this brand voice' });

    fireEvent.keyDown(control, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith('on');

    fireEvent.keyDown(control, { key: ' ' });
    expect(onChange).toHaveBeenLastCalledWith('on');

    onChange.mockClear();
    fireEvent.keyDown(control, { key: 'Tab' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('reports the on state and toggles it off', () => {
    const onChange = vi.fn();
    render(<Slider value="on" onChange={onChange} ariaLabel="Yearly billing" />);
    const control = screen.getByRole('switch', { name: 'Yearly billing' });

    expect(control.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(control);
    expect(onChange).toHaveBeenCalledWith('off');
  });

  it('supports a visible label through ariaLabelledby', () => {
    const onChange = vi.fn();
    render(
      <>
        <span id="shadow-label">Shadow</span>
        <Slider
          value="off"
          onChange={onChange}
          ariaLabelledby="shadow-label"
        />
      </>
    );

    expect(screen.getByRole('switch', { name: 'Shadow' })).toBeTruthy();
  });

  it('is not focusable or operable while disabled', () => {
    const onChange = vi.fn();
    render(
      <Slider value="off" onChange={onChange} ariaLabel="Disabled setting" disabled />
    );
    const control = screen.getByRole('switch', { name: 'Disabled setting' });

    expect(control.getAttribute('tabindex')).toBe('-1');
    expect(control.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(control);
    fireEvent.keyDown(control, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
  });
});
