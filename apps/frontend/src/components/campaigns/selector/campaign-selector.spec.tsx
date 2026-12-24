import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

type CampaignFixture = { id: string; name: string; color: string; archived: boolean };

const { campaigns, hookData, mockFetch, mockToast, mockMutate, permissions } = vi.hoisted(
  () => ({
    campaigns: [
      { id: 'c1', name: 'Spring launch', color: '#2b5cd3', archived: false },
      { id: 'c2', name: 'Summer promo', color: '#e11d48', archived: false },
      { id: 'c3', name: 'Autumn recap', color: '#16a34a', archived: true },
    ] as CampaignFixture[],
    hookData: { all: undefined as CampaignFixture[] | undefined, tagged: [] },
    mockFetch: vi.fn(),
    mockToast: vi.fn(),
    mockMutate: vi.fn(),
    permissions: { resolved: true, canUpdate: true },
  })
);

vi.mock('swr', () => ({ mutate: mockMutate }));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', () => ({
  useCampaigns: () => ({ data: hookData.all ?? campaigns }),
  useCampaignsForEntity: () => ({ data: hookData.tagged }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: permissions.resolved,
    hasPermission: (resource: string, action: string) =>
      resource === 'posts' && action === 'update' ? permissions.canUpdate : false,
  }),
}));

import { CampaignSelector } from './campaign-selector';

const renderSelector = () =>
  render(<CampaignSelector entityType="file" entityId="file-1" />);

describe('CampaignSelector keyboard and pointer access', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hookData.all = undefined;
    hookData.tagged = [];
    permissions.resolved = true;
    permissions.canUpdate = true;
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
  });

  it('exposes combobox/listbox semantics and filters options as you type', () => {
    renderSelector();
    const input = screen.getByRole('combobox');

    expect(input.getAttribute('aria-expanded')).toBe('false');
    fireEvent.focus(input);

    expect(input.getAttribute('aria-expanded')).toBe('true');
    const listbox = screen.getByRole('listbox');
    expect(input.getAttribute('aria-controls')).toBe(listbox.id);
    expect(screen.getAllByRole('option')).toHaveLength(3);
    expect(input.getAttribute('aria-activedescendant')).toBe(
      `${listbox.id}-option-0`
    );

    fireEvent.change(input, { target: { value: 'sum' } });
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain('Summer promo');
  });

  it('selects the active option with ArrowDown + Enter', async () => {
    renderSelector();
    const input = screen.getByRole('combobox');

    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toMatch(/-option-1$/);

    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(mockFetch).toHaveBeenCalledWith(
      '/campaigns/c2/items',
      expect.objectContaining({ method: 'POST' })
    );
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({
      entityType: 'file',
      entityId: 'file-1',
    });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect((input as HTMLInputElement).value).toBe('');
  });

  it('wraps backwards from the first option to the last with ArrowUp', async () => {
    renderSelector();
    const input = screen.getByRole('combobox');

    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(mockFetch).toHaveBeenCalledWith(
      '/campaigns/c3/items',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('activates a focused option button (native Enter/Space dispatch click)', async () => {
    renderSelector();
    const input = screen.getByRole('combobox');
    fireEvent.focus(input);

    const option = screen.getByRole('option', { name: /Autumn recap/ });
    expect(option.tagName).toBe('BUTTON');
    expect(option.getAttribute('tabindex')).not.toBe('-1');

    fireEvent.blur(input, { relatedTarget: option });
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.focus(option);
    expect(option.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(option);

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(mockFetch).toHaveBeenCalledWith(
      '/campaigns/c3/items',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('still adds a campaign with a pointer click', async () => {
    renderSelector();
    fireEvent.focus(screen.getByRole('combobox'));

    fireEvent.click(screen.getByRole('option', { name: /Spring launch/ }));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(mockFetch).toHaveBeenCalledWith(
      '/campaigns/c1/items',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('closes the list when Escape is pressed on a focused option', () => {
    renderSelector();
    const input = screen.getByRole('combobox');

    act(() => input.focus());
    const option = screen.getByRole('option', { name: /Spring launch/ });
    act(() => option.focus());

    fireEvent.keyDown(option, { key: 'Escape' });

    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(input.getAttribute('aria-expanded')).toBe('false');
  });

  it('lets Escape reach a parent modal when no option list is shown', () => {
    hookData.all = [];
    const documentKeyDown = vi.fn();
    document.addEventListener('keydown', documentKeyDown);
    try {
      renderSelector();
      const input = screen.getByRole('combobox');

      fireEvent.focus(input);
      expect(screen.queryByRole('listbox')).toBeNull();

      fireEvent.keyDown(input, { key: 'Escape' });

      expect(documentKeyDown).toHaveBeenCalledTimes(1);
      expect(documentKeyDown.mock.calls[0][0].defaultPrevented).toBe(false);
    } finally {
      document.removeEventListener('keydown', documentKeyDown);
    }
  });

  it('returns focus to the input after a keyboard-activated option is added', async () => {
    mockMutate.mockImplementation(async () => {
      hookData.tagged = [campaigns[0]];
    });
    const { rerender } = renderSelector();
    const input = screen.getByRole('combobox');

    act(() => input.focus());
    const option = screen.getByRole('option', { name: /Spring launch/ });
    act(() => option.focus());

    fireEvent.click(option);
    rerender(<CampaignSelector entityType="file" entityId="file-1" />);

    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(document.activeElement).toBe(input);
  });

  it('closes the list with Escape without bubbling to a document-level modal handler', () => {
    const documentKeyDown = vi.fn();
    document.addEventListener('keydown', documentKeyDown);
    try {
      renderSelector();
      const input = screen.getByRole('combobox');

      fireEvent.focus(input);
      expect(screen.getByRole('listbox')).toBeTruthy();

      fireEvent.keyDown(input, { key: 'Escape' });

      expect(screen.queryByRole('listbox')).toBeNull();
      expect(documentKeyDown).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', documentKeyDown);
    }
  });

  it('keeps tagged campaigns readable but hides tagging controls without posts:update', () => {
    permissions.canUpdate = false;
    hookData.tagged = [campaigns[0]];
    renderSelector();

    expect(screen.getByText('Spring launch')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  });

  it('retains tagging controls while permissions are unresolved', () => {
    permissions.resolved = false;
    permissions.canUpdate = false;
    hookData.tagged = [campaigns[0]];
    renderSelector();

    expect(screen.getByRole('combobox')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
  });
});
