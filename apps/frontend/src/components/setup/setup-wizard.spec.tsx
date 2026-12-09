import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

const mockT = vi.fn((_key: string, fallback?: string) => fallback ?? _key);
const mockReplace = vi.fn();
const mockMutate = vi.fn();
const mockFetch = vi.fn();

let summaryData: any = { aiProviderActive: false };
// What the /settings/roles/me SWR returns. `data: null` mirrors a RESOLVED
// member/viewer-ish lookup (no privileged role); `permissionsError` flips it to
// a FAILED fetch (loaded but unresolved) — the backend-restart case.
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
  default: (key: string, _fetcher: any, opts?: any) => {
    if (key === '/dashboard/summary') {
      return { data: summaryData, mutate: vi.fn() };
    }
    if (key === '/settings/roles/me' && permissionsError) {
      return { data: undefined, error: new Error('boom'), isLoading: false, mutate: vi.fn() };
    }
    return { data: permissionsData, mutate: vi.fn() };
  },
  useSWRConfig: () => ({ mutate: mockMutate }),
}));

vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, onClick, disabled, ...props }: any) => (
    <button type="button" onClick={onClick} disabled={disabled} {...props}>
      {children}
    </button>
  ),
}));

vi.mock('./steps/step-import', () => ({ StepImport: () => <div data-testid="step-import" /> }));
vi.mock('./steps/step-llm', () => ({ StepLlm: () => <div data-testid="step-llm" /> }));
vi.mock('./steps/step-ai-media', () => ({ StepAiMedia: () => <div data-testid="step-ai-media" /> }));
vi.mock('./steps/step-channels', () => ({ StepChannels: () => <div data-testid="step-channels" /> }));
vi.mock('./steps/step-content-packs', () => ({ StepContentPacks: () => <div data-testid="step-content-packs" /> }));
vi.mock('./steps/step-storage', () => ({ StepStorage: () => <div data-testid="step-storage" /> }));
vi.mock('./steps/step-shortlinks', () => ({ StepShortlinks: () => <div data-testid="step-shortlinks" /> }));
vi.mock('./steps/step-vpn', () => ({ StepVpn: () => <div data-testid="step-vpn" /> }));

vi.mock('./setup-stepper', () => ({
  SetupStepper: ({ currentStep }: any) => <div data-testid={`stepper-${currentStep}`} />,
}));

import { SetupWizard } from './setup-wizard';

describe('SetupWizard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    summaryData = { aiProviderActive: false };
    permissionsData = null;
    permissionsError = false;
    setupCompleted = false;
    window.sessionStorage.clear();
  });

  it('disables Next on the LLM step when no LLM is active', () => {
    window.sessionStorage.setItem('setup:step', '1');
    render(<SetupWizard />);
    const next = screen.getByRole('button', { name: /next/i }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
  });

  it('enables Next on the LLM step when an LLM is active', () => {
    summaryData = { aiProviderActive: true };
    window.sessionStorage.setItem('setup:step', '1');
    render(<SetupWizard />);
    const next = screen.getByRole('button', { name: /next/i }) as HTMLButtonElement;
    expect(next.disabled).toBe(false);
  });

  it('advances to the next step when Next is clicked', () => {
    summaryData = { aiProviderActive: true };
    render(<SetupWizard />);
    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    expect(screen.getByTestId('stepper-1')).toBeDefined();
  });

  it('restores the active step from sessionStorage after an OAuth round-trip', () => {
    summaryData = { aiProviderActive: true };
    window.sessionStorage.setItem('setup:step', '2'); // e.g. left off on the Channels step
    render(<SetupWizard />);
    expect(screen.getByTestId('stepper-2')).toBeDefined();
  });

  it('persists the active step to sessionStorage when advancing', () => {
    summaryData = { aiProviderActive: true };
    render(<SetupWizard />);
    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    expect(window.sessionStorage.getItem('setup:step')).toBe('1');
  });

  it('Finish calls complete endpoint, mutates /user/self, then navigates to /dashboard', async () => {
    summaryData = { aiProviderActive: true };
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ setupCompleted: true }) });

    render(<SetupWizard />);
    fireEvent.click(screen.getByRole('button', { name: /finish setup/i }));

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith('/settings/setup/complete', { method: 'POST' });
    });
    expect(mockMutate).toHaveBeenCalledWith(
      '/user/self',
      expect.any(Function),
      { revalidate: true }
    );
    expect(mockReplace).toHaveBeenCalledWith('/dashboard');
  });

  it('redirects a completed organization away from the one-time wizard', async () => {
    setupCompleted = true;
    permissionsData = { role: 'owner', permissions: [], isSuperAdmin: false };
    render(<SetupWizard />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/dashboard'));
  });

  it('ejects a resolved member to /dashboard (dead-end wizard guard)', async () => {
    // Default mock: /settings/roles/me resolved with no privileged role.
    render(<SetupWizard />);
    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/dashboard');
    });
  });

  it('ejects to /dashboard when the permissions fetch FAILS (backend blip) instead of stranding a member', async () => {
    permissionsError = true;
    render(<SetupWizard />);
    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/dashboard');
    });
  });

  it('does not eject an owner while permissions resolve', () => {
    permissionsData = { role: 'owner', permissions: [], isSuperAdmin: false };
    render(<SetupWizard />);
    expect(mockReplace).not.toHaveBeenCalled();
  });
});
