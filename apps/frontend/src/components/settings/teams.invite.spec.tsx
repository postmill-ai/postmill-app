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
  useRoles: () => ({ data: [] }),
}));
vi.mock('@hookform/resolvers/class-validator', () => ({
  classValidatorResolver: () => undefined,
}));

import { InviteMemberForm } from './teams.component';

const submitInvite = () => {
  fireEvent.change(screen.getByPlaceholderText('Enter email'), {
    target: { value: 'new@example.com' },
  });
  fireEvent.click(screen.getByText('Send Invitation Link'));
};

const response = (status: number, body: unknown = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: vi.fn(async () => body),
});

beforeEach(() => {
  mockFetch.mockReset();
  mockToast.mockReset();
  mockCopy.mockReset();
});

describe('InviteMemberForm — refused invitation', () => {
  it('keeps the form open and reports the refusal instead of claiming the link was sent', async () => {
    mockFetch.mockResolvedValue(
      response(402, { message: 'You have reached your member limit' })
    );
    const onDone = vi.fn();
    render(<InviteMemberForm onDone={onDone} />);

    submitInvite();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'You have reached your member limit',
        'warning'
      )
    );
    expect(mockToast).not.toHaveBeenCalledWith('Invitation link sent', 'success');
    expect(mockCopy).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('does not claim a link was copied when the server accepted without one', async () => {
    mockFetch.mockResolvedValue(response(201, {}));
    const onDone = vi.fn();
    render(<InviteMemberForm onDone={onDone} />);

    fireEvent.change(screen.getByPlaceholderText('Enter email'), {
      target: { value: 'new@example.com' },
    });
    fireEvent.click(screen.getByText('Send Invitation Link'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Invitation link sent', 'success')
    );
    expect(mockCopy).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('does not duplicate the shared rate-limit notice on a 429', async () => {
    mockFetch.mockResolvedValue(response(429, { message: 'Too many requests' }));
    const onDone = vi.fn();
    render(<InviteMemberForm onDone={onDone} />);

    submitInvite();

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(mockToast).not.toHaveBeenCalled();
    expect(mockCopy).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('reports the invitation only after the server accepts it', async () => {
    mockFetch.mockResolvedValue(
      response(201, { url: 'https://app.postmill.ai/invite/abc' })
    );
    const onDone = vi.fn();
    render(<InviteMemberForm onDone={onDone} />);

    submitInvite();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Invitation link sent', 'success')
    );
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
