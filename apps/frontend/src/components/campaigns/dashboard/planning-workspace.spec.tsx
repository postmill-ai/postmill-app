import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchMock = vi.fn();
const toastShowMock = vi.fn();
const mutateDraftsMock = vi.fn();
const onMutateMock = vi.fn();
let draftData: Record<string, unknown[]> = {};
let canUpdate = true;
let permissionsResolved = true;

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: permissionsResolved,
    hasPermission: (resource: string, action: string) =>
      resource === 'posts' && action === 'update' ? canUpdate : false,
  }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
      fallback
    ),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShowMock }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', () => ({
  useCampaignDrafts: () => ({ data: draftData, error: undefined as undefined, mutate: mutateDraftsMock }),
}));

import { PlanningWorkspace } from './planning-workspace';

const pending = {
  id: 'p1',
  group: 'g1',
  content: 'Pending draft',
  approvalStatus: 'pending',
  integration: { id: 'i1', name: 'Channel', providerIdentifier: 'instagram' },
};
const approved = { ...pending, id: 'p2', group: 'g2', content: 'Approved draft', approvalStatus: 'approved' };

beforeEach(() => {
  draftData = { g1: [pending], g2: [approved] };
  canUpdate = true;
  permissionsResolved = true;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async (): Promise<never[]> => [] });
  toastShowMock.mockReset();
  mutateDraftsMock.mockClear();
  onMutateMock.mockClear();
});
afterEach(cleanup);

describe('PlanningWorkspace', () => {
  it('filters In review to pending drafts while Draft retains approval states', () => {
    const { rerender } = render(
      <PlanningWorkspace campaignId="c1" onMutate={onMutateMock} embedded approvalFilter="pending" />
    );
    expect(screen.getByText('Pending draft')).toBeTruthy();
    expect(screen.queryByText('Approved draft')).toBeNull();
    rerender(<PlanningWorkspace campaignId="c1" onMutate={onMutateMock} embedded approvalFilter="all" />);
    expect(screen.getByText('Approved draft')).toBeTruthy();
  });

  it.each([
    ['Approve', '/campaigns/c1/drafts/p1/approve'],
    ['Reject', '/campaigns/c1/drafts/p1/reject'],
    ['Promote', '/campaigns/c1/promote'],
  ])('keeps %s reachable and calls the existing endpoint', async (action, endpoint) => {
    draftData = { g1: [pending] };
    render(<PlanningWorkspace campaignId="c1" onMutate={onMutateMock} embedded approvalFilter="all" />);
    fireEvent.click(screen.getByRole('button', { name: 'Draft actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: action }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: 'POST' })));
    expect(mutateDraftsMock).toHaveBeenCalled();
    expect(onMutateMock).toHaveBeenCalled();
  });

  it('promotes each selected draft once when drafts belong to different groups', async () => {
    render(<PlanningWorkspace campaignId="c1" onMutate={onMutateMock} />);
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[1]);
    fireEvent.click(checkboxes[3]);

    expect(screen.queryAllByRole('button', { name: 'Promote 3' })).toHaveLength(0);
    fireEvent.click(screen.getAllByRole('button', { name: 'Promote 2' })[0]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/campaigns/c1/promote',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ postIds: ['p1', 'p2'] }),
      })
    ));
  });

  it('keeps the count unique when the second group is selected first', async () => {
    render(<PlanningWorkspace campaignId="c1" onMutate={onMutateMock} />);
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[3]);
    fireEvent.click(checkboxes[1]);

    expect(screen.queryAllByRole('button', { name: 'Promote 3' })).toHaveLength(0);
    fireEvent.click(screen.getAllByRole('button', { name: 'Promote 2' })[0]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/campaigns/c1/promote',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ postIds: ['p2', 'p1'] }),
      })
    ));
  });

  it('keeps selections from other groups when a group selects all of its rows', () => {
    render(<PlanningWorkspace campaignId="c1" onMutate={onMutateMock} />);
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[1]);
    fireEvent.click(checkboxes[2]);

    // g1's draft plus g2's only draft: two unique selections, never three.
    expect(screen.getAllByRole('button', { name: 'Promote 2' }).length).toBeGreaterThan(0);
  });

  it('retains bulk selection and promotion', async () => {
    draftData = { g1: [pending, approved] };
    render(<PlanningWorkspace campaignId="c1" onMutate={onMutateMock} embedded approvalFilter="all" />);
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[1]);
    fireEvent.click(checkboxes[2]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Promote 2' })[0]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/campaigns/c1/promote',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ postIds: ['p1', 'p2'] }) })
    ));
  });

  it('warns when bulk promote is rejected by the network and restores the selection', async () => {
    draftData = { g1: [pending, approved] };
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    render(<PlanningWorkspace campaignId="c1" onMutate={onMutateMock} embedded approvalFilter="all" />);
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[1]);
    fireEvent.click(checkboxes[2]);
    const promoteButton = screen.getAllByRole('button', { name: 'Promote 2' })[0];
    fireEvent.click(promoteButton);

    await waitFor(() =>
      expect(toastShowMock).toHaveBeenCalledWith('Failed to promote drafts', 'warning')
    );
    expect(screen.getAllByRole('button', { name: 'Promote 2' }).length).toBeGreaterThan(0);
    for (const button of screen.getAllByRole('button', { name: 'Promote 2' })) {
      expect(button.getAttribute('aria-busy')).toBeNull();
      expect((button as HTMLButtonElement).disabled).toBe(false);
    }
    expect(mutateDraftsMock).not.toHaveBeenCalled();
    expect(onMutateMock).not.toHaveBeenCalled();
  });

  it.each([
    ['Approve', '/campaigns/c1/drafts/p1/approve', 'Failed to approve draft'],
    ['Reject', '/campaigns/c1/drafts/p1/reject', 'Failed to reject draft'],
  ])('warns when %s is rejected by the network', async (action, endpoint, warning) => {
    draftData = { g1: [pending] };
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    render(<PlanningWorkspace campaignId="c1" onMutate={onMutateMock} embedded approvalFilter="all" />);
    fireEvent.click(screen.getByRole('button', { name: 'Draft actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: action }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: 'POST' })));
    await waitFor(() => expect(toastShowMock).toHaveBeenCalledWith(warning, 'warning'));
    expect(mutateDraftsMock).not.toHaveBeenCalled();
    expect(onMutateMock).not.toHaveBeenCalled();
  });

  it('keeps drafts readable while hiding mutation controls without posts:update', () => {
    canUpdate = false;
    draftData = { g1: [pending] };
    render(<PlanningWorkspace campaignId="c1" onMutate={onMutateMock} embedded approvalFilter="all" />);

    expect(screen.getByText('Pending draft')).toBeTruthy();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /Promote/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Draft actions' }));
    expect(screen.getByRole('menuitem', { name: 'Open in composer' })).toBeTruthy();
    for (const action of ['Approve', 'Reject', 'Promote']) {
      expect(screen.queryByRole('menuitem', { name: action })).toBeNull();
    }
  });

  it('retains mutation controls while permissions are unresolved', () => {
    canUpdate = false;
    permissionsResolved = false;
    draftData = { g1: [pending] };
    render(<PlanningWorkspace campaignId="c1" onMutate={onMutateMock} embedded approvalFilter="all" />);

    expect(screen.getAllByRole('checkbox').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Draft actions' }));
    for (const action of ['Approve', 'Reject', 'Promote']) {
      expect(screen.getByRole('menuitem', { name: action })).toBeTruthy();
    }
  });
});
