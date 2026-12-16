import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovedAppsComponent } from './approved-apps.component';

const appName = "Rick's App";
const clientName = "Rick's Client";
const organizationName = "Rick's Org";

const mocks = vi.hoisted(() => ({
  deleteDialog: vi.fn(),
  fetch: vi.fn(),
  toasterShow: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toasterShow }),
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: mocks.deleteDialog,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  // Emulate i18next, which HTML-escapes interpolated values unless the call
  // site passes interpolation: { escapeValue: false }.
  useT: () => (
    _key: string,
    fallback: string,
    params?: Record<string, any>
  ) =>
    Object.entries(params || {})
      .filter(([key]) => key !== 'interpolation')
      .reduce((text, [key, value]) => {
        const raw = String(value);
        const escaped =
          params?.interpolation?.escapeValue === false
            ? raw
            : raw
                .replaceAll('&', '&amp;')
                .replaceAll("'", '&#39;')
                .replaceAll('/', '&#x2F;');
        return text.replaceAll(`{{${key}}}`, escaped);
      }, fallback),
}));

const renderComponent = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ApprovedAppsComponent />
    </SWRConfig>
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deleteDialog.mockResolvedValue(false);
  mocks.fetch.mockImplementation(async (url: string) => ({
    ok: true,
    json: async () =>
      url === '/user/approved-apps'
        ? [
            {
              id: 'app-1',
              createdAt: '2026-01-02T00:00:00.000Z',
              oauthApp: { name: appName },
            },
          ]
        : [
            {
              id: 'grant-1',
              createdAt: '2026-01-02T00:00:00.000Z',
              client: { name: clientName },
              organization: { name: organizationName },
            },
          ],
  }));
});

describe('ApprovedAppsComponent i18n interpolations', () => {
  it("keeps an approved app's apostrophes in the revoke confirmation", async () => {
    renderComponent();
    await screen.findByText(appName);

    fireEvent.click(screen.getAllByRole('button', { name: 'Revoke' })[0]);

    expect(mocks.deleteDialog).toHaveBeenCalledWith(
      "Are you sure you want to revoke access for Rick's App?"
    );
  });

  it("keeps a federation client's apostrophes in the revoke confirmation", async () => {
    renderComponent();
    await screen.findByText(clientName);

    fireEvent.click(screen.getAllByRole('button', { name: 'Revoke' })[1]);

    expect(mocks.deleteDialog).toHaveBeenCalledWith(
      "Are you sure you want to revoke access for Rick's Client?"
    );
  });

  it("keeps an organization's apostrophes in the Postmill ID sign-ins label", async () => {
    renderComponent();

    expect(await screen.findByText("Organization: Rick's Org")).toBeTruthy();
  });
});
