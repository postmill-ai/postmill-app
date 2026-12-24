import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

const mockT = vi.fn((_key: string, fallback?: string, opts?: Record<string, any>) =>
  (fallback ?? _key)
    .replace('{{current}}', String(opts?.current ?? ''))
    .replace('{{total}}', String(opts?.total ?? '')),
);
const mockReplace = vi.fn();
const mockMutate = vi.fn();
const mockFetch = vi.fn();
const mockOpenModal = vi.fn();

let summaryData: any = { aiProviderActive: false };
let permissionsData: any = null;
let permissionsError = false;
let setupCompleted = false;

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ setupCompleted }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace }),
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('swr', () => ({
  default: (key: string) => {
    if (key === '/dashboard/summary') return { data: summaryData, mutate: vi.fn() };
    if (key === '/settings/roles/me' && permissionsError) {
      return { data: undefined as undefined, error: new Error('boom'), isLoading: false, mutate: vi.fn() };
    }
    return { data: permissionsData, mutate: vi.fn() };
  },
  useSWRConfig: () => ({ mutate: mockMutate }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal }),
}));
vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, onClick, disabled, secondary: _secondary, innerClassName: _innerClassName, ...props }: any) => (
    <button type="button" onClick={onClick} disabled={disabled} {...props}>{children}</button>
  ),
}));
vi.mock('./steps/step-import', () => ({ StepImport: () => <div data-testid="step-import" /> }));
vi.mock('./steps/step-llm', () => ({ StepLlm: () => <div data-testid="step-llm" /> }));
vi.mock('./steps/step-channels', () => ({ StepChannels: () => <div data-testid="step-channels" /> }));
vi.mock('./steps/step-brand', () => ({ StepBrand: () => <div data-testid="step-brand" /> }));
vi.mock('./steps/step-extras', () => ({ StepExtras: () => <div data-testid="step-extras" /> }));
vi.mock('./setup-stepper', () => ({
  SetupStepper: ({ steps, currentStep, completedSteps, skippedSteps }: any) => (
    <div data-testid={`stepper-${currentStep}`}>
      {steps.map((step: any, index: number) => (
        <span
          key={step.id}
          data-step-id={step.id}
          data-completed={completedSteps.has(index)}
          data-skipped={skippedSteps.has(index)}
        >
          {step.label}
        </span>
      ))}
    </div>
  ),
}));

import { SetupWizard } from './setup-wizard';
import {
  SetupGuideButton,
  SetupGuideProvider,
} from './setup-guide';

const renderWizard = () => render(
  <SetupGuideProvider>
    <SetupGuideButton />
    <SetupWizard />
  </SetupGuideProvider>,
);

describe('SetupWizard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    summaryData = { aiProviderActive: false };
    permissionsData = null;
    permissionsError = false;
    setupCompleted = false;
    window.sessionStorage.clear();
  });

  it('renders the four plain-language steps in order without an Import step', () => {
    const { container } = renderWizard();
    const steps = Array.from(container.querySelectorAll('[data-step-id]'));
    expect(steps.map((step) => step.getAttribute('data-step-id'))).toEqual(['channels', 'brand', 'llm', 'extras']);
    expect(steps.map((step) => step.textContent)).toEqual([
      'Connect your accounts',
      'Your brand',
      'Turn on AI',
      'Extras (optional)',
    ]);
    expect(screen.getByTestId('step-channels')).toBeDefined();
    expect(screen.queryByTestId('step-import')).toBeNull();
  });

  it('keeps the footer and its action row wrapping on narrow screens', () => {
    summaryData = { aiProviderActive: true };
    window.sessionStorage.setItem('setup:step', 'extras');
    renderWizard();

    // The fixed 64px bar used to squeeze its links and buttons into one
    // unreadable row on phones. The footer must grow into rows instead, and
    // the actions must wrap so a long (localized) label can never push the
    // row past the viewport.
    const back = screen.getByRole('button', { name: 'Back' });
    const leftGroup = back.parentElement as HTMLElement;
    const footer = leftGroup.parentElement as HTMLElement;
    const actions = screen.getByRole('button', { name: 'Finish setup' })
      .parentElement as HTMLElement;

    expect(footer.className).toContain('mobile:h-auto');
    expect(footer.className).toContain('mobile:flex-col');
    expect(footer.className).toContain('mobile:items-stretch');
    expect(leftGroup.className).toContain('mobile:flex-col');
    expect(back.className).toContain('mobile:self-start');
    expect(actions.className).toContain('mobile:justify-end');
    expect(actions.className).toContain('mobile:flex-wrap');
  });

  it('opens the guide beside the current step and updates it when the step changes', () => {
    permissionsData = { role: 'owner', isSystem: true, permissions: [], isSuperAdmin: false };
    renderWizard();
    const trigger = screen.getByRole('button', { name: 'Setup guide' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-controls')).toBeNull();

    fireEvent.click(trigger);

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger.getAttribute('aria-controls')).toBe('setup-guide-panel');
    expect(document.getElementById('setup-guide-panel')).not.toBeNull();
    expect(screen.getByRole('complementary')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Connect your accounts' })).toBeDefined();
    expect(screen.getByText('Choose the social channel you want to connect.')).toBeDefined();
    expect(screen.getByTestId('step-channels')).toBeDefined();
    expect(screen.getByRole('link', { name: 'Contact support' }).getAttribute('href')).toBe('mailto:support@postmill.ai');
    expect(screen.getByRole('link', { name: 'Read the full guide' }).getAttribute('href')).toBe('https://docs.postmill.ai/user-guide/first-run-setup');
    expect(screen.getByRole('link', { name: 'Read the full guide' }).getAttribute('target')).toBe('_blank');
    expect(screen.queryByRole('link', { name: /Need help\? Read the setup guide/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(screen.getByRole('heading', { name: 'Your brand' })).toBeDefined();
    expect(screen.getByText('Enter the name people know your brand by.')).toBeDefined();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('closes the guide with Escape and restores focus to its trigger', () => {
    renderWizard();
    const trigger = screen.getByRole('button', { name: 'Setup guide' });
    fireEvent.click(trigger);
    const close = screen.getByRole('button', { name: 'Close setup guide' });

    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('complementary')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(screen.getByTestId('step-channels')).toBeDefined();
  });

  it('does not close the guide with Escape while a modal dialog is open', () => {
    renderWizard();
    const trigger = screen.getByRole('button', { name: 'Setup guide' });
    fireEvent.click(trigger);

    render(
      <div role="dialog" aria-modal="true">
        <input aria-label="API key" />
      </div>,
    );
    const dialogInput = screen.getByLabelText('API key');

    fireEvent.keyDown(dialogInput, { key: 'Escape' });

    // `queryByRole` returns null when nothing matches, so assert the panel is
    // still there explicitly — `toBeDefined()` would pass for null too.
    expect(screen.queryByRole('complementary')).not.toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('closes the guide with Escape when no dialog is open', () => {
    renderWizard();
    const trigger = screen.getByRole('button', { name: 'Setup guide' });
    fireEvent.click(trigger);

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('complementary')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('shows API-key and cost guidance on the AI step', () => {
    window.sessionStorage.setItem('setup:step', 'llm');
    renderWizard();
    fireEvent.click(screen.getByRole('button', { name: 'Setup guide' }));

    expect(screen.getByRole('heading', { name: 'Turn on AI' })).toBeDefined();
    expect(screen.getByText(/Start with Google Gemini/)).toBeDefined();
    expect(screen.getByText(/a chat subscription does not include one/)).toBeDefined();
    expect(screen.getByRole('heading', { name: 'What will it cost?' })).toBeDefined();
    expect(screen.getByText(/AI usage is billed by the provider/)).toBeDefined();
  });

  it('shows optional-provider guidance on the Extras step', () => {
    window.sessionStorage.setItem('setup:step', 'extras');
    renderWizard();
    fireEvent.click(screen.getByRole('button', { name: 'Setup guide' }));

    expect(screen.getByRole('heading', { name: 'Extras (optional)' })).toBeDefined();
    expect(screen.getByText(/Open Advanced only if you need custom storage/)).toBeDefined();
    expect(screen.getByText(/skip extras to leave them all for later/)).toBeDefined();
  });

  it('disables Continue on the AI step when no AI provider is active', () => {
    window.sessionStorage.setItem('setup:step', 'llm');
    renderWizard();
    expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();
    expect(screen.getByText('Next: Extras (optional)')).toBeDefined();
  });

  it('enables Continue on the AI step when an AI provider is active', () => {
    summaryData = { aiProviderActive: true };
    window.sessionStorage.setItem('setup:step', 'llm');
    renderWizard();
    expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('advances with Continue and persists the new step ID', () => {
    renderWizard();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByTestId('stepper-1')).toBeDefined();
    expect(screen.getByTestId('step-brand')).toBeDefined();
    expect(window.sessionStorage.getItem('setup:step')).toBe('brand');
  });

  it('skips optional steps without calling setup completion', () => {
    renderWizard();
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(screen.getByTestId('stepper-1')).toBeDefined();
    expect(mockFetch).not.toHaveBeenCalledWith('/settings/setup/complete', { method: 'POST' });
  });

  it('clears skipped state after the user revisits and completes the step', () => {
    renderWizard();
    const channelsStep = () => document.querySelector('[data-step-id="channels"]') as HTMLElement;

    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(channelsStep().getAttribute('data-skipped')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(screen.getByTestId('stepper-1')).toBeDefined();
    expect(channelsStep().getAttribute('data-skipped')).toBe('false');
    expect(channelsStep().getAttribute('data-completed')).toBe('true');
  });

  it.each([
    ['0', 0],
    ['1', 2],
    ['2', 3],
    ['3', 0],
    ['4', 3],
    ['5', 3],
    ['6', 3],
    ['7', 3],
  ])('migrates legacy index %s to step %i', (saved, expected) => {
    window.sessionStorage.setItem('setup:step', saved);
    renderWizard();
    expect(screen.getByTestId(`stepper-${expected}`)).toBeDefined();
  });

  it('restores a saved step ID and rejects invalid state', () => {
    window.sessionStorage.setItem('setup:step', 'brand');
    const { unmount } = renderWizard();
    expect(screen.getByTestId('stepper-1')).toBeDefined();
    unmount();

    window.sessionStorage.setItem('setup:step', 'not-a-step');
    renderWizard();
    expect(screen.getByTestId('stepper-0')).toBeDefined();
  });

  it('finishes from Extras, mutates /user/self, clears progress, then navigates', async () => {
    summaryData = { aiProviderActive: true };
    window.sessionStorage.setItem('setup:step', 'extras');
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ setupCompleted: true }) });
    renderWizard();
    fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/settings/setup/complete', { method: 'POST' }));
    expect(mockMutate).toHaveBeenCalledWith('/user/self', expect.any(Function), { revalidate: true });
    expect(window.sessionStorage.getItem('setup:step')).toBeNull();
    expect(window.sessionStorage.getItem('setup:extras:open')).toBeNull();
    expect(mockReplace).toHaveBeenCalledWith('/dashboard');
  });

  it('skips Extras through the same guarded completion path', async () => {
    summaryData = { aiProviderActive: true };
    window.sessionStorage.setItem('setup:step', 'extras');
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    renderWizard();
    fireEvent.click(screen.getByRole('button', { name: 'Skip extras' }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/settings/setup/complete', { method: 'POST' }));
  });

  it('redirects a completed organization away from the one-time wizard', async () => {
    setupCompleted = true;
    permissionsData = { role: 'owner', isSystem: true, permissions: [], isSuperAdmin: false };
    renderWizard();
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/dashboard'));
  });

  it('does not offer completion before Extras or without an active provider', () => {
    summaryData = { aiProviderActive: true };
    const { unmount } = renderWizard();
    expect(screen.queryByRole('button', { name: 'Finish setup' })).toBeNull();
    unmount();

    summaryData = { aiProviderActive: false };
    window.sessionStorage.setItem('setup:step', 'extras');
    renderWizard();
    expect(screen.queryByRole('button', { name: 'Finish setup' })).toBeNull();
    expect((screen.getByRole('button', { name: 'Skip extras' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('opens Import in a modal for owners', () => {
    permissionsData = { role: 'owner', isSystem: true, permissions: [], isSuperAdmin: false };
    renderWizard();
    fireEvent.click(screen.getByRole('button', { name: 'Moving from another Postmill workspace? Import it' }));
    expect(mockOpenModal).toHaveBeenCalledWith(expect.objectContaining({ id: 'setup-import' }));
  });

  it('shows Import to an organization admin', () => {
    permissionsData = { role: 'admin', isSystem: true, permissions: [], isSuperAdmin: false };
    renderWizard();
    expect(screen.getByRole('button', { name: 'Moving from another Postmill workspace? Import it' })).toBeDefined();
  });

  it('hides Import from a platform super admin without an owner/admin membership', () => {
    permissionsData = { role: null, permissions: [], isSuperAdmin: true };
    renderWizard();
    expect(screen.queryByRole('button', { name: 'Moving from another Postmill workspace? Import it' })).toBeNull();
  });

  it('hides Import while permissions are still resolving', () => {
    permissionsData = undefined;
    renderWizard();
    expect(screen.queryByRole('button', { name: 'Moving from another Postmill workspace? Import it' })).toBeNull();
  });

  it('ejects a resolved member to /dashboard', async () => {
    renderWizard();
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/dashboard'));
  });

  it('ejects when the permissions fetch fails instead of stranding a member', async () => {
    permissionsError = true;
    renderWizard();
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/dashboard'));
  });

  it('does not eject an owner while permissions resolve', () => {
    permissionsData = { role: 'owner', isSystem: true, permissions: [], isSuperAdmin: false };
    renderWizard();
    expect(mockReplace).not.toHaveBeenCalled();
  });
});
