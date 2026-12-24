import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SWRConfig } from 'swr';
import React from 'react';

const mockToasterShow = vi.fn();

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToasterShow }),
}));

const mockDeleteDialog = vi.fn().mockResolvedValue(false);

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: mockDeleteDialog,
}));

interface ProviderFormModalProps {
  onClose: () => void;
  onSaved: () => void;
  editProvider?: MockProvider | null;
  presetType?: string;
}

const mockProviderFormModal = vi.fn((props: ProviderFormModalProps) => {
  void props;
  return null;
});

vi.mock('@postmill-ai/frontend/components/settings/storage/provider-form.modal', () => ({
  ProviderFormModal: (props: ProviderFormModalProps) => mockProviderFormModal(props),
}));

// The config form opens through the shared modal manager (openModal) — capture
// it (no ModalManager in this suite) and render `children` manually where the
// form props are under test.
type OpenModalParams = {
  title: { props: { identifier: string; name: string; action: string } };
  children: (close: () => void) => React.ReactNode;
};

const mockOpenModal = vi.fn();

vi.mock('@postmill-ai/frontend/components/layout/new-modal', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useModals: () => ({
    openModal: mockOpenModal,
    closeAll: vi.fn(),
    closeById: vi.fn(),
  }),
}));

vi.mock('@postmill-ai/frontend/components/settings/storage/migration.modal', () => ({
  MigrationModal: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/settings/storage/audit.tab', () => ({
  AuditTab: (): null => null,
}));

// storage.tab reads the kernel provider catalog to surface featured/version
// status; tests set `mockCatalog` per case (mirrors shortlinks/vpn specs).
vi.mock('@postmill-ai/frontend/components/settings/shared/use-provider-catalog', () => ({
  useProviderCatalog: () => ({ data: mockCatalog }),
}));

type MockProvider = {
  id: string;
  type: string;
  name: string;
  mounted: boolean;
  quotaBytes: string | null;
  bucket: string | null;
  region: string | null;
};

type MockUsage = {
  providers: Array<{ id: string; name: string; usageBytes: number | null }>;
};

type MockQuotaStatus = {
  usedBytes: number;
  quotaBytes: number;
  percentUsed: number;
  warning: boolean;
} | null;

type MockUsageBreakdown = {
  byFolder: Array<{ folderId: string; folderName: string; totalBytes: number }>;
  byProvider: Array<{ providerId: string; providerName: string; totalBytes: number }>;
} | null;

let mockProviders: MockProvider[] = [];
let mockUsage: MockUsage = { providers: [] };
let mockQuotaStatus: MockQuotaStatus = null;
let mockUsageBreakdown: MockUsageBreakdown = null;
let mockCatalog: Array<Record<string, unknown>> = [];

const mockFetchFn = vi.fn(async (url: string) => {
  if (url === '/settings/storage') {
    return { ok: true, json: () => Promise.resolve(mockProviders) };
  }
  if (typeof url === 'string' && url.startsWith('/settings/storage/usage-breakdown')) {
    return { ok: true, json: () => Promise.resolve(mockUsageBreakdown) };
  }
  if (typeof url === 'string' && url.startsWith('/settings/storage/usage')) {
    return { ok: true, json: () => Promise.resolve(mockUsage) };
  }
  if (typeof url === 'string' && url.startsWith('/settings/storage/quota-status')) {
    return { ok: true, json: () => Promise.resolve(mockQuotaStatus) };
  }
  return { ok: true, json: () => Promise.resolve({}) };
});

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));

const localProvider = {
  id: 'local-1',
  type: 'LOCAL',
  name: 'Local Storage',
  mounted: true,
  quotaBytes: null as null,
  bucket: null as null,
  region: null as null,
};

const s3Provider = {
  id: 's3-1',
  type: 'S3',
  name: 'AWS S3 Provider',
  mounted: true,
  quotaBytes: '10737418240',
  bucket: 'my-bucket',
  region: 'us-east-1',
};

beforeEach(() => {
  vi.clearAllMocks();
  mockProviders = [];
  mockUsage = { providers: [] };
  mockQuotaStatus = null;
  mockUsageBreakdown = null;
  mockCatalog = [];
});

function renderWithSWR(ui: React.ReactElement) {
  return render(
    <SWRConfig value={{ dedupingInterval: 0, provider: () => new Map() }}>
      {ui}
    </SWRConfig>
  );
}

describe('StorageTab', () => {
  describe('provider list (ProviderListShell)', () => {
    it('renders the "Storage Providers" heading and the always-on LOCAL card', async () => {
      mockProviders = [localProvider, s3Provider];

      const { StorageTab } = await import('./storage.tab');
      renderWithSWR(<StorageTab />);

      await waitFor(() => {
        expect(screen.getByText('Storage Providers')).toBeDefined();
        // LOCAL provider surfaces as the "Postmill Storage" card.
        expect(screen.getByText('Postmill Storage')).toBeDefined();
      });
    });

    it('renders a configured non-LOCAL provider by name with an Unmount action when mounted', async () => {
      mockProviders = [localProvider, s3Provider];

      const { StorageTab } = await import('./storage.tab');
      renderWithSWR(<StorageTab />);

      await waitFor(() => {
        expect(screen.getByText('AWS S3 Provider')).toBeDefined();
        expect(screen.getByText('Unmount')).toBeDefined();
      });
    });

    it('shows a Mount action (the On/Off toggle) for an unmounted provider', async () => {
      mockProviders = [localProvider, { ...s3Provider, mounted: false }];

      const { StorageTab } = await import('./storage.tab');
      renderWithSWR(<StorageTab />);

      await waitFor(() => {
        expect(screen.getByText('AWS S3 Provider')).toBeDefined();
        expect(screen.getByText('Mount')).toBeDefined();
      });
      // No mounted instance, so no Unmount affordance.
      expect(screen.queryByText('Unmount')).toBeNull();
    });

    it('renders template rows for cloud provider types — no Configure/Edit buttons', async () => {
      mockProviders = [localProvider];

      const { StorageTab } = await import('./storage.tab');
      renderWithSWR(<StorageTab />);

      await waitFor(() => {
        expect(screen.getByText('Storage Providers')).toBeDefined();
      });
      // Always-present "add another" template rows, one per cloud provider type.
      expect(screen.getByText('Cloudflare R2')).toBeDefined();
      // Rows are clickable instead — no Edit/Configure affordances anywhere.
      expect(screen.queryByText('Configure')).toBeNull();
      expect(screen.queryByText('Edit')).toBeNull();
    });

    it('shows the catalog sunset date on a deprecated provider banner', async () => {
      mockProviders = [localProvider, s3Provider];
      mockCatalog = [
        {
          domain: 'storage',
          providerId: 's3',
          version: 'v1',
          displayName: 'AWS S3',
          status: 'deprecated',
          sunsetAt: '2027-01-01T00:00:00.000Z',
        },
      ];

      const { StorageTab } = await import('./storage.tab');
      renderWithSWR(<StorageTab />);

      await waitFor(() => {
        expect(screen.getByText('AWS S3 Provider')).toBeDefined();
      });

      // Both the configured S3 instance and its template row are pinned to v1,
      // so each renders the dated deprecation banner — not the generic one.
      expect(screen.getAllByText(/will be retired on/).length).toBe(2);
      expect(screen.queryByText(/Version v1 is deprecated\./)).toBeNull();
    });

    it('opens the edit modal when a configured instance row is clicked', async () => {
      mockProviders = [localProvider, s3Provider];

      const { StorageTab } = await import('./storage.tab');
      renderWithSWR(<StorageTab />);

      await waitFor(() => {
        expect(screen.getByText('AWS S3 Provider')).toBeDefined();
      });
      fireEvent.click(screen.getByText('AWS S3 Provider'));

      const call = mockOpenModal.mock.calls.at(-1);
      expect(call).toBeDefined();
      const [params] = call as [OpenModalParams];
      expect(params.title.props).toMatchObject({
        identifier: 'S3',
        name: 'AWS S3 Provider',
        action: 'edit',
      });

      // The modal children mount the (mocked) form with the instance to edit.
      renderWithSWR(<>{params.children(vi.fn())}</>);
      expect(mockProviderFormModal).toHaveBeenCalledWith(
        expect.objectContaining({
          editProvider: expect.objectContaining({ id: 's3-1', type: 'S3' }),
        }),
      );
    });

    it('opens the add modal preset to the template type when a template row is clicked', async () => {
      mockProviders = [localProvider];

      const { StorageTab } = await import('./storage.tab');
      renderWithSWR(<StorageTab />);

      await waitFor(() => {
        expect(screen.getByText('Cloudflare R2')).toBeDefined();
      });
      fireEvent.click(screen.getByText('Cloudflare R2'));

      const call = mockOpenModal.mock.calls.at(-1);
      expect(call).toBeDefined();
      const [params] = call as [OpenModalParams];
      expect(params.title.props).toMatchObject({
        identifier: 'CLOUDFLARE_R2',
        name: 'Cloudflare R2',
        action: 'setup',
      });

      renderWithSWR(<>{params.children(vi.fn())}</>);
      expect(mockProviderFormModal).toHaveBeenCalledWith(
        expect.objectContaining({
          editProvider: undefined,
          presetType: 'CLOUDFLARE_R2',
        }),
      );
    });

    it('local (Postmill Storage) is display-only: no modal on click, no Test action', async () => {
      mockProviders = [localProvider];

      const { StorageTab } = await import('./storage.tab');
      renderWithSWR(<StorageTab />);

      await waitFor(() => {
        expect(screen.getByText('Postmill Storage')).toBeDefined();
      });
      fireEvent.click(screen.getByText('Postmill Storage'));

      expect(mockOpenModal).not.toHaveBeenCalled();
      // Built-in storage has no settings and no connection test.
      expect(screen.queryByText('Test')).toBeNull();
    });
  });

  describe('no Primary (multi-mount; Mount is the toggle)', () => {
    it('does not render a "Set Default" / "Make Primary" affordance', async () => {
      mockProviders = [localProvider, s3Provider];

      const { StorageTab } = await import('./storage.tab');
      renderWithSWR(<StorageTab />);

      await waitFor(() => {
        expect(screen.getByText('Storage Providers')).toBeDefined();
      });

      // Storage is intentionally multi-mount with no Primary (§1.4 / §3.1).
      expect(screen.queryByText('Set Default')).toBeNull();
      expect(screen.queryByText('Make Primary')).toBeNull();
    });
  });

  describe('kernel catalog matching', () => {
    // BACKBLAZE_B2 and the other multi-word types must keep their underscores
    // when mapped to a kernel providerId (`backblaze_b2`), or the catalog row is
    // never found and its featured/lifecycle state is silently ignored.
    const backblazeProvider = {
      id: 'b2-1',
      type: 'BACKBLAZE_B2',
      name: 'B2 Production',
      mounted: true,
      quotaBytes: null as null,
      bucket: 'b2-bucket',
      region: 'us-west-004',
    };

    it('maps BACKBLAZE_B2 to backblaze_b2 and reflects featured + deprecated', async () => {
      mockProviders = [localProvider, backblazeProvider];
      mockCatalog = [
        {
          domain: 'storage',
          providerId: 'backblaze_b2',
          version: 'v1',
          displayName: 'Backblaze B2',
          status: 'deprecated',
          featured: true,
          featuredSortOrder: 0,
        },
      ];

      const { StorageTab } = await import('./storage.tab');
      renderWithSWR(<StorageTab />);

      await waitFor(() => {
        expect(screen.getByText('B2 Production')).toBeDefined();
      });

      // The configured instance and the template row both match the catalog
      // entry, so each surfaces the Featured badge and deprecation banner.
      expect(screen.getAllByText('Featured').length).toBe(2);
      expect(screen.getAllByText(/Version v1 is deprecated/).length).toBe(2);
    });
  });
});
