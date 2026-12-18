import { fireEvent, render, screen } from '@testing-library/react';
import { CancellationFeedback } from './cancellation-feedback';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

describe('CancellationFeedback', () => {
  it('skips cancellation feedback in one click without a character minimum', () => {
    const onSkip = vi.fn();
    const onSubmit = vi.fn();
    render(<CancellationFeedback mode="cancel" onSkip={onSkip} onSubmit={onSubmit} />);

    fireEvent.click(screen.getByRole('button', { name: 'Skip and cancel' }));

    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('submits a quick reason and short optional details', () => {
    const onSubmit = vi.fn();
    render(<CancellationFeedback mode="cancel" onSkip={vi.fn()} onSubmit={onSubmit} />);

    fireEvent.click(screen.getByRole('button', { name: 'Too expensive' }));
    fireEvent.change(screen.getByLabelText('Tell us more (optional)'), { target: { value: 'short' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));

    expect(onSubmit).toHaveBeenCalledWith({ reason: 'too_expensive', feedback: 'short' });
    expect(screen.getByRole('button', { name: 'Too expensive' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('uses feedback-only actions and never shows a cancellation action', () => {
    const onSubmit = vi.fn();
    render(<CancellationFeedback mode="feedback" onSkip={vi.fn()} onSubmit={onSubmit} />);

    expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send feedback' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button', { name: 'Other' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send feedback' }));
    expect(onSubmit).toHaveBeenCalledWith({ reason: 'other', feedback: undefined });
  });
});
