import React from 'react';
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
} from 'vitest';
import {
  render,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from '@testing-library/react';
import { SWRConfig } from 'swr';

const h = vi.hoisted(() => ({
  fetchImpl: vi.fn(
    (..._args: any[]) => Promise.resolve({ ok: true, json: async () => [] }) as any
  ),
  toasterShow: vi.fn(),
  openModal: vi.fn(),
  closeAll: vi.fn(),
  closeById: vi.fn(),
  deleteDialog: vi.fn(async (..._args: any[]) => true),
}));

const jsonResponse = (ok: boolean, body: any, status = ok ? 200 : 500) => ({
  ok,
  status,
  json: async () => body,
});

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => (...args: any[]) => h.fetchImpl(...args),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: (...args: any[]) => h.toasterShow(...args) }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal: (...args: any[]) => h.openModal(...args),
    closeAll: (...args: any[]) => h.closeAll(...args),
    closeById: (...args: any[]) => h.closeById(...args),
  }),
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: (...args: any[]) => h.deleteDialog(...args),
}));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: () => ({}),
}));

// The composer is a full-screen editor; this spec only needs the callback it
// exposes, so render a trigger that submits a representative composer payload.
vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: ({ addEditSets }: any) => (
    <button
      data-testid="mock-composer-submit"
      onClick={() =>
        addEditSets({
          posts: [
            {
              integration: { id: 'int-1' },
              value: [{ content: 'Hello' }],
            },
          ],
        })
      }
    >
      mock composer
    </button>
  ),
}));

import { Sets } from './sets';

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    {children}
  </SWRConfig>
);

beforeEach(() => {
  vi.clearAllMocks();
  h.fetchImpl.mockImplementation(async (url: string, options: RequestInit = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    if (url === '/sets' && method === 'GET') {
      return jsonResponse(true, []);
    }
    if (url === '/integrations/list') {
      return jsonResponse(true, { integrations: [] });
    }
    return jsonResponse(true, {});
  });
});

afterEach(() => {
  cleanup();
});

describe('Sets template save', () => {
  it('keeps the editor open and preserves the name when the server rejects the save', async () => {
    h.fetchImpl.mockImplementation(async (url: string, options: RequestInit = {}) => {
      const method = (options.method || 'GET').toUpperCase();
      if (url === '/sets' && method === 'GET') return jsonResponse(true, []);
      if (url === '/integrations/list') return jsonResponse(true, { integrations: [] });
      if (url === '/sets' && method === 'POST') {
        return jsonResponse(false, { message: 'You cannot create post templates' }, 403);
      }
      return jsonResponse(true, {});
    });

    const view = render(<Sets />, { wrapper });

    fireEvent.click(await screen.findByText('Add Template'));
    const composerChildren = h.openModal.mock.calls[0][0].children;
    view.rerender(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        {composerChildren}
      </SWRConfig>
    );

    fireEvent.click(screen.getByTestId('mock-composer-submit'));
    const saveChildren = h.openModal.mock.calls[1][0].children;
    const closeSaveDialog = vi.fn();
    view.rerender(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        {typeof saveChildren === 'function'
          ? saveChildren(closeSaveDialog)
          : saveChildren}
      </SWRConfig>
    );

    const nameInput = screen.getByPlaceholderText('Enter a name for this set');
    fireEvent.change(nameInput, { target: { value: 'Launch template' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('You cannot create post templates')).toBeTruthy();
    expect(h.closeAll).not.toHaveBeenCalled();
    expect(h.closeById).not.toHaveBeenCalled();
    expect(closeSaveDialog).not.toHaveBeenCalled();
    expect(h.toasterShow).not.toHaveBeenCalledWith(
      'Template saved successfully',
      'success'
    );
    expect((nameInput as HTMLInputElement).value).toBe('Launch template');
  });

  it('closes the editor and reports success after a successful save', async () => {
    const view = render(<Sets />, { wrapper });

    fireEvent.click(await screen.findByText('Add Template'));
    const composerChildren = h.openModal.mock.calls[0][0].children;
    view.rerender(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        {composerChildren}
      </SWRConfig>
    );

    fireEvent.click(screen.getByTestId('mock-composer-submit'));
    const saveChildren = h.openModal.mock.calls[1][0].children;
    const closeSaveDialog = vi.fn();
    view.rerender(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        {typeof saveChildren === 'function'
          ? saveChildren(closeSaveDialog)
          : saveChildren}
      </SWRConfig>
    );

    fireEvent.change(screen.getByPlaceholderText('Enter a name for this set'), {
      target: { value: 'Launch template' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(closeSaveDialog).toHaveBeenCalled());
    expect(h.closeById).toHaveBeenCalledWith('add-edit-modal');
    expect(h.closeAll).not.toHaveBeenCalled();
    expect(h.toasterShow).toHaveBeenCalledWith(
      'Template saved successfully',
      'success'
    );
  });
});

describe('Sets template delete', () => {
  const set = {
    id: 'set-1',
    name: 'Launch template',
    content: JSON.stringify({
      posts: [{ integration: { id: 'int-1' }, value: [{ content: 'Hello' }] }],
    }),
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  it('shows an error and keeps the template when the server rejects the delete', async () => {
    h.fetchImpl.mockImplementation(async (url: string, options: RequestInit = {}) => {
      const method = (options.method || 'GET').toUpperCase();
      if (url === '/sets' && method === 'GET') return jsonResponse(true, [set]);
      if (url === '/integrations/list') return jsonResponse(true, { integrations: [] });
      if (url === `/sets/${set.id}` && method === 'DELETE') {
        return jsonResponse(false, { message: 'Template no longer exists' }, 404);
      }
      return jsonResponse(true, {});
    });

    render(<Sets />, { wrapper });

    expect(await screen.findByText('Launch template')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        'Template no longer exists',
        'warning'
      )
    );
    expect(h.toasterShow).not.toHaveBeenCalledWith(
      'Template deleted successfully',
      'success'
    );
    expect(screen.getByText('Launch template')).toBeTruthy();
  });

  it('reports success only after a successful delete', async () => {
    h.fetchImpl.mockImplementation(async (url: string, options: RequestInit = {}) => {
      const method = (options.method || 'GET').toUpperCase();
      if (url === '/sets' && method === 'GET') return jsonResponse(true, [set]);
      if (url === '/integrations/list') return jsonResponse(true, { integrations: [] });
      if (url === `/sets/${set.id}` && method === 'DELETE') return jsonResponse(true, {});
      return jsonResponse(true, {});
    });

    render(<Sets />, { wrapper });

    expect(await screen.findByText('Launch template')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        'Template deleted successfully',
        'success'
      )
    );
  });
});
