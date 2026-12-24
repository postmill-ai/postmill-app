import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const h = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  toasterShow: vi.fn(),
  openModal: vi.fn(),
  closeAll: vi.fn(),
  composerProps: undefined as any,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.toasterShow }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal: h.openModal,
    closeAll: h.closeAll,
    closeById: vi.fn(),
    closeCurrent: vi.fn(),
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetchMock,
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => true,
  }),
}));

vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: (props: any) => {
    h.composerProps = props;
    return <div data-testid="composer" />;
  },
}));

vi.mock('@postmill-ai/frontend/components/shared/close-modal-button', () => ({
  CloseModalButton: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: () => ({}),
}));

vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/tagged-items-panels', () => ({
  PanelItem: ({ item, onOpen }: any) => (
    <button type="button" onClick={onOpen}>
      {item.name}
    </button>
  ),
  AddItemsModal: (): null => null,
}));

import { CampaignTemplatesSection } from './campaign-templates-section';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';

const ok = (body: unknown) => ({ ok: true, json: async () => body }) as Response;
const failed = () => ({ ok: false, status: 500, json: async () => ({}) }) as Response;

const templateContent = {
  inter: 7,
  posts: [{ value: [{ content: 'Template body' }] }],
};

const templates = [
  { id: 'set-1', entityType: 'set', name: 'Launch template', icon: '' },
] as any[];

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
);

const renderSection = () =>
  render(
    <CampaignTemplatesSection campaignId="campaign-1" templates={templates} onMutate={vi.fn()} />,
    { wrapper }
  );

const clickTemplate = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Launch template' }));
};

beforeEach(() => {
  useLaunchStore.getState().reset();
  h.fetchMock.mockReset();
  h.toasterShow.mockReset();
  h.openModal.mockReset();
  h.closeAll.mockReset();
  h.composerProps = undefined;
  h.fetchMock.mockImplementation((url: string) => {
    if (url === '/integrations/list') {
      return Promise.resolve(ok({ integrations: [{ id: 'integration-1' }] }));
    }
    return Promise.resolve(ok([]));
  });
});

afterEach(cleanup);

describe('CampaignTemplatesSection template opening', () => {
  it('opens the composer with the parsed template once the set loads', async () => {
    h.fetchMock.mockImplementation((url: string) => {
      if (url === '/integrations/list') {
        return Promise.resolve(ok({ integrations: [{ id: 'integration-1' }] }));
      }
      return Promise.resolve(
        ok([{ id: 'set-1', name: 'Launch template', content: JSON.stringify(templateContent) }])
      );
    });

    renderSection();
    await clickTemplate();

    await waitFor(() => expect(h.openModal).toHaveBeenCalledTimes(1));
    expect(h.toasterShow).not.toHaveBeenCalled();

    const params = h.openModal.mock.calls[0][0];
    render(params.children);
    expect(h.composerProps.set).toEqual(templateContent);
  });

  it('applies a legacy bare-posts array template', async () => {
    const legacyPosts = [{ value: [{ content: 'Legacy template body' }] }];
    h.fetchMock.mockImplementation((url: string) => {
      if (url === '/integrations/list') {
        return Promise.resolve(ok({ integrations: [{ id: 'integration-1' }] }));
      }
      return Promise.resolve(
        ok([{ id: 'set-1', name: 'Launch template', content: JSON.stringify(legacyPosts) }])
      );
    });

    renderSection();
    await clickTemplate();

    await waitFor(() => expect(h.openModal).toHaveBeenCalledTimes(1));
    expect(h.toasterShow).not.toHaveBeenCalled();

    const params = h.openModal.mock.calls[0][0];
    render(params.children);
    expect(h.composerProps.set).toEqual({ posts: legacyPosts });
  });

  it('keeps the composer closed until the set request resolves', async () => {
    let resolveSets: (value: Response) => void = () => undefined;
    const setsPromise = new Promise<Response>((resolve) => {
      resolveSets = resolve;
    });
    h.fetchMock.mockImplementation((url: string) => {
      if (url === '/integrations/list') {
        return Promise.resolve(ok({ integrations: [{ id: 'integration-1' }] }));
      }
      return setsPromise;
    });

    renderSection();
    await clickTemplate();

    expect(h.openModal).not.toHaveBeenCalled();
    resolveSets(
      ok([{ id: 'set-1', name: 'Launch template', content: JSON.stringify(templateContent) }])
    );
    await waitFor(() => expect(h.openModal).toHaveBeenCalledTimes(1));
  });

  it.each<[string, () => Promise<Response>]>([
    ['the sets request fails', () => Promise.resolve(failed())],
    ['the sets request rejects', () => Promise.reject(new Error('network down'))],
    ['the template is missing from the response', () => Promise.resolve(ok([]))],
    [
      'the template content is malformed',
      () => Promise.resolve(ok([{ id: 'set-1', name: 'Launch template', content: '{not json' }])),
    ],
    [
      'the template content is missing',
      () => Promise.resolve(ok([{ id: 'set-1', name: 'Launch template' }])),
    ],
    [
      'the template content is not an object',
      () => Promise.resolve(ok([{ id: 'set-1', name: 'Launch template', content: '"hello"' }])),
    ],
  ])('reports an error and keeps the list when %s', async (_label, setsResponse) => {
    h.fetchMock.mockImplementation((url: string) => {
      if (url === '/integrations/list') {
        return Promise.resolve(ok({ integrations: [{ id: 'integration-1' }] }));
      }
      return setsResponse();
    });

    renderSection();
    await clickTemplate();

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith('Failed to load templates', 'warning')
    );
    expect(h.openModal).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Launch template' })).toBeTruthy();
  });

  it.each<[string, string]>([
    ['an object without a posts array', JSON.stringify({ inter: 7 })],
    ['an empty legacy posts array', '[]'],
    ['an empty posts array', JSON.stringify({ posts: [] })],
    [
      'a posts entry without a value array',
      JSON.stringify({ posts: [{ integration: { id: 'integration-1' } }] }),
    ],
  ])('reports an error and keeps the list when the template content is %s', async (_label, content) => {
    h.fetchMock.mockImplementation((url: string) => {
      if (url === '/integrations/list') {
        return Promise.resolve(ok({ integrations: [{ id: 'integration-1' }] }));
      }
      return Promise.resolve(
        ok([{ id: 'set-1', name: 'Launch template', content }])
      );
    });

    renderSection();
    await clickTemplate();

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith('Failed to load templates', 'warning')
    );
    expect(h.openModal).not.toHaveBeenCalled();
    expect(useLaunchStore.getState().campaignId).toBeNull();
    expect(screen.getByRole('button', { name: 'Launch template' })).toBeTruthy();
  });
});
