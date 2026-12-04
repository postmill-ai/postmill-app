import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SellDesignForm } from './sell-design-form';
import { ResultView } from './sell-design-dialog';
import type { SellDesignPreflight } from './sell-design.utils';

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mocks.fetch }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, params?: Record<string, unknown>) => {
    return Object.entries(params || {}).reduce((text, [name, value]) => text.replaceAll(`{{${name}}}`, String(value)), fallback);
  },
}));

const terms = {
  sellerAgreement: { version: 'a1', title: 'Seller Agreement', url: '/legal/seller-agreement' },
  license: { version: 'l1', title: 'Licence', types: [
    { type: 'non_exclusive', copies: 'unlimited', editionLimit: null, conflictsWith: ['limited_run'], mustCostMoreThanOthers: false, text: 'Full standard licence' },
    { type: 'limited_run', copies: 'limited', editionLimit: { min: 2, max: 100000 }, conflictsWith: ['non_exclusive'], mustCostMoreThanOthers: false, text: 'Full limited licence' },
    { type: 'exclusive', copies: 'one', editionLimit: null, conflictsWith: [], mustCostMoreThanOthers: true, text: 'Full exclusive licence' },
  ] },
  offers: { min: 1, max: 3 }, currency: 'usd',
  price: { freeAllowed: true, minPaidCents: 100, maxCents: 2147483647 }, commissionBps: 2000,
  limits: { tags: { perTemplate: 15, maxLength: 32 } },
};
const options = {
  terms,
  categories: {
    categories: [
      { slug: 'industries', name: 'Industries', parent: null, depth: 0 },
      { slug: 'coffee', name: 'Coffee Shops', parent: 'industries', depth: 1 },
    ],
    limits: { perTree: 5 },
  },
};
const state = {
  designName: 'Summer Sale', designId: 'design-1', isDirty: false,
  doc: { mode: 'image', outputs: [{ id: 'output-1', name: 'Instagram', width: 1080, height: 1080, children: [] }] },
};
const store = (selector: any) => selector(state);
const preflight: SellDesignPreflight = {
  jobReady: true,
  docVersion: 17,
  mode: 'image',
  outputs: [{ id: 'output-1', name: 'Instagram', width: 1080, height: 1080, pageCount: 1 }],
  rights: { stock: true, customFonts: true, fontFamilies: ['Brand Sans'], externalHosts: ['cdn.example.com'] },
  missingAssets: [],
  videoExports: { required: 0, available: null },
};

const renderForm = (preflightOverride: SellDesignPreflight = preflight, onDirtyChange?: (dirty: boolean) => void, formOptions = options) => {
  const onSubmitted = vi.fn();
  render(<SellDesignForm store={store} options={formOptions} storeOrigin="https://templates.postmill.ai" preflight={preflightOverride} onDirtyChange={onDirtyChange} onCancel={vi.fn()} onSubmitted={onSubmitted} />);
  return onSubmitted;
};

const openReview = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  fireEvent.click(screen.getByRole('button', { name: 'Industries › Coffee Shops' }));
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '12.00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
};

const acceptAgreement = () => {
  const label = screen.getByText(/I have read and accept/);
  fireEvent.click(label.previousElementSibling!);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ id: 'submission-1', status: 'queued', storeOrigin: 'https://templates.postmill.ai' }) });
});

describe('SellDesignForm', () => {
  it('walks all four steps, proves the review facts and clears dirty state after submission', async () => {
    const onDirtyChange = vi.fn();
    const onSubmitted = renderForm(preflight, onDirtyChange);
    expect(screen.getByDisplayValue('Summer Sale')).toBeTruthy();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    const description = screen.getByPlaceholderText('Describe the content, editable formats and intended use.');
    expect(description.getAttribute('maxLength')).toBe('2000');
    fireEvent.change(description, { target: { value: 'Editable summer promotion' } });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Industries › Coffee Shops' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '12.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(screen.getByText('Editable summer promotion')).toBeTruthy();
    expect(screen.getByText(/Standard licence \$12\.00/)).toBeTruthy();
    expect(screen.getByText(/You earn approximately \$9\.60/)).toBeTruthy();
    expect(screen.getByText('Instagram · 1080×1080 · 1 page')).toBeTruthy();
    expect(screen.getByText('Document version').nextElementSibling?.textContent).toBe('17');
    expect(screen.getByText('Stock assets').nextElementSibling?.textContent).toBe('Yes');
    expect(screen.getByText('Custom fonts').nextElementSibling?.textContent).toBe('Yes: Brand Sans');
    expect(screen.getByText('External hosts').nextElementSibling?.textContent).toBe('cdn.example.com');
    expect(screen.getByRole('button', { name: 'Edit Details' })).toBeTruthy();
    acceptAgreement();
    fireEvent.click(screen.getByRole('button', { name: 'Submit for review' }));

    await waitFor(() => expect(onSubmitted).toHaveBeenCalled());
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    const [url, init] = mocks.fetch.mock.calls.at(-1);
    expect(url).toBe('/template-store/submissions/image');
    expect(JSON.parse(init.body)).toMatchObject({
      designId: 'design-1', name: 'Summer Sale', description: 'Editable summer promotion', categories: ['coffee'], sellerAgreementVersion: 'a1',
      offers: [{ licenseType: 'non_exclusive', priceCents: 1200 }],
    });
  });

  it('requires a category before advancing', () => {
    renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByRole('alert').textContent).toBe('Choose at least one category.');
  });

  it('does not render NaN earnings for an invalid price', () => {
    renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Industries › Coffee Shops' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: 'not-a-price' } });
    expect(screen.getByText(/Buyer pays \$0\.00/)).toBeTruthy();
    expect(screen.queryByText(/NaN/)).toBeNull();
  });

  it('shows a search hint when more than 100 categories match', () => {
    const manyCategories = {
      ...options,
      categories: {
        categories: [
          { slug: 'industries', name: 'Industries', parent: null, depth: 0 },
          ...Array.from({ length: 101 }, (_, index) => ({ slug: `category-${index}`, name: `Category ${index}`, parent: 'industries', depth: 1 })),
        ],
        limits: { perTree: 5 },
      },
    };
    renderForm(preflight, undefined, manyCategories);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByText('Showing the first 100 matches. Search to narrow the list.')).toBeTruthy();
    fireEvent.change(screen.getAllByDisplayValue('')[0], { target: { value: 'Category 100' } });
    expect(screen.queryByText('Showing the first 100 matches. Search to narrow the list.')).toBeNull();
  });

  it('recovers after a tag suggestion request fails', async () => {
    mocks.fetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ok: true, json: async () => ({ tags: [{ slug: 'coffee', label: 'Coffee' }] }) });
    renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const input = screen.getByPlaceholderText('Type a tag and press Enter');
    fireEvent.change(input, { target: { value: 'co' } });
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: 'cof' } });
    await waitFor(() => expect(screen.getByRole('button', { name: '+ Coffee' })).toBeTruthy());
  });

  it.each([
    [{ ...preflight, jobReady: false, jobError: 'Render failed safely' }, 'Render failed safely'],
    [{ ...preflight, missingAssets: ['hero.png'] }, 'Resolve missing assets before submitting: hero.png'],
    [{ ...preflight, mode: 'video' as const, videoExports: { required: 2, available: 1 } }, 'This submission needs 2 video exports, but only 1 are available. Free an export allowance or remove formats before submitting.'],
  ])('blocks a known preflight failure before submission', (blockedPreflight, message) => {
    renderForm(blockedPreflight);
    openReview();
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect((screen.getByRole('button', { name: 'Submit for review' }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('shows singular video output wording and permits an unknown allowance', () => {
    renderForm({ ...preflight, mode: 'video', videoExports: { required: 1, available: null } });
    openReview();
    expect(screen.getByText('1 required · available allowance unknown')).toBeTruthy();
    expect(screen.getByText(/Rendering 1 output uses 1 video-export credit/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Submit for review' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('Sell Design result states', () => {
  const base = { id: 's1', storeOrigin: 'https://templates.postmill.ai', name: 'Summer Sale' };
  it.each([
    ['pending_review', 'Your design is pending review'],
    ['live', 'Your design is live'],
    ['rejected', 'The listing was not approved'],
    ['suspended', 'Paused by the store'],
    ['delisted', 'Removed from sale'],
    ['deleted', 'Deleted from the storefront'],
    ['future_state', 'This listing has a new store status'],
  ])('renders %s with useful recovery', (status, title) => {
    render(<ResultView submission={{ ...base, status } as any} onClose={vi.fn()} onNew={vi.fn()} onRetry={vi.fn()} />);
    expect(screen.getByText(title)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View selling dashboard' })).toBeTruthy();
  });
});
