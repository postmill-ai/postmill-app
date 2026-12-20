import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { fetchMock, deleteDialogMock, variables } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  deleteDialogMock: vi.fn(),
  variables: { isSecured: true },
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => variables,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: deleteDialogMock,
}));

import { LogoutComponent } from './logout.component';

const originalLocation = window.location;
const locationMock = { href: '' };

describe('LogoutComponent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    variables.isSecured = true;
    locationMock.href = '';
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: locationMock,
    });
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
  });

  it('revokes the server session and redirects home after confirmation', async () => {
    deleteDialogMock.mockResolvedValue(true);
    fetchMock.mockResolvedValue({ ok: true });

    render(<LogoutComponent isIcon />);
    fireEvent.click(screen.getByRole('button'));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/user/logout', { method: 'POST' })
    );
    await waitFor(() => expect(locationMock.href).toBe('/'));
  });

  it('does nothing when the confirmation is dismissed', async () => {
    deleteDialogMock.mockResolvedValue(false);

    render(<LogoutComponent />);
    fireEvent.click(screen.getByRole('button'));

    await waitFor(() => expect(deleteDialogMock).toHaveBeenCalled());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(locationMock.href).toBe('');
  });
});
