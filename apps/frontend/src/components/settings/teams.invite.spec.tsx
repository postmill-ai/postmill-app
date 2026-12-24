import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockFetch = vi.fn();
const mockToast = vi.fn();
const mockCopy = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));
vi.mock('copy-to-clipboard', () => ({ default: (...args: unknown[]) => mockCopy(...args) }));
vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useRoles: () => ({ data: [] as never[] }),
}));
vi.mock('@hookform/resolvers/class-validator', () => ({
  classValidatorResolver: (): undefined => undefined,
}));

import { InviteMemberForm } from './teams.component';

const fillEmail = () => {
  fireEvent.change(screen.getByPlaceholderText('Enter email'), {
    target: { value: 'new@example.com' },
  });
};

const submitInvite = () => {
  fillEmail();
  fireEvent.click(screen.getByText('Send Invitation Link'));
};

beforeEach(() => {
  mockFetch.mockReset();
  mockToast.mockReset();
  mockCopy.mockReset();
});

describe('InviteMemberForm — refused invitation', () => {
  it('keeps the form open and reports the refusal instead of claiming the link was sent', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 402,
      json: async () => ({ message: 'You have reached your member limit' }),
    });
    const onDone = vi.fn();
    render(<InviteMemberForm onDone={onDone} />);

    submitInvite();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('You have reached your member limit', 'warning')
    );
    expect(mockToast).not.toHaveBeenCalledWith('Invitation link sent', 'success');
    expect(mockCopy).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('never parses a refusal envelope as a link to copy', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ message: 'You do not have permission' }),
    });
    const onDone = vi.fn();
    render(<InviteMemberForm onDone={onDone} />);

    fireEvent.click(screen.getByLabelText('Send invitation via email?'));
    submitInvite();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('You do not have permission', 'warning')
    );
    expect(mockCopy).not.toHaveBeenCalled();
    expect(mockToast).not.toHaveBeenCalledWith('Link copied to clipboard', 'success');
    expect(onDone).not.toHaveBeenCalled();
  });

  it('shows the generic failure when a refusal body cannot be read', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 402,
      json: async () => {
        throw new Error('no body');
      },
    });
    const onDone = vi.fn();
    render(<InviteMemberForm onDone={onDone} />);

    submitInvite();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Failed to send invitation', 'warning')
    );
    expect(mockToast).not.toHaveBeenCalledWith('Invitation link sent', 'success');
    expect(mockCopy).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    expect(screen.getByText('Send Invitation Link')).toBeTruthy();
  });

  it('leaves the 429 rate-limit notice to the shared fetch handler', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ message: 'ThrottlerException: Too Many Requests' }),
    });
    const onDone = vi.fn();
    render(<InviteMemberForm onDone={onDone} />);

    submitInvite();

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(mockToast).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('reports the invitation only after the server accepts it', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ url: 'https://app.postmill.ai/invite/abc' }),
    });
    const onDone = vi.fn();
    render(<InviteMemberForm onDone={onDone} />);

    submitInvite();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Invitation link sent', 'success')
    );
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('copies the link only after the server accepts the invitation', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ url: 'https://app.postmill.ai/invite/abc' }),
    });
    const onDone = vi.fn();
    render(<InviteMemberForm onDone={onDone} />);

    fireEvent.click(screen.getByLabelText('Send invitation via email?'));
    submitInvite();

    await waitFor(() =>
      expect(mockCopy).toHaveBeenCalledWith('https://app.postmill.ai/invite/abc')
    );
    expect(mockToast).toHaveBeenCalledWith('Link copied to clipboard', 'success');
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
