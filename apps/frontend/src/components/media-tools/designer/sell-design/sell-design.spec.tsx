import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SellDesignForm } from './sell-design-form';
import { ResultView } from './sell-design-dialog';

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mocks.fetch }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, params?: Record<string, unknown>) => {
    if (key.startsWith('sell_step_')) return key.replace('sell_step_', '');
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

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ id: 'submission-1', status: 'queued', storeOrigin: 'https://templates.postmill.ai' }) });
});

describe('SellDesignForm', () => {
  it('walks all four steps and submits listing metadata, price and current agreement', async () => {
    const onSubmitted = vi.fn();
    render(<SellDesignForm store={store} options={options} storeOrigin="https://templates.postmill.ai" onCancel={vi.fn()} onSubmitted={onSubmitted} />);
    expect(screen.getByDisplayValue('Summer Sale')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Industries › Coffee Shops' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '12.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByText('Standard licence $12.00')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /I have read and accept/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit for review' }));

    await waitFor(() => expect(onSubmitted).toHaveBeenCalled());
    const [url, init] = mocks.fetch.mock.calls.at(-1);
    expect(url).toBe('/template-store/submissions/image');
    expect(JSON.parse(init.body)).toMatchObject({
      designId: 'design-1', name: 'Summer Sale', categories: ['coffee'], sellerAgreementVersion: 'a1',
      offers: [{ licenseType: 'non_exclusive', priceCents: 1200 }],
    });
  });

  it('requires a category before advancing', () => {
    render(<SellDesignForm store={store} options={options} storeOrigin="https://templates.postmill.ai" onCancel={vi.fn()} onSubmitted={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByRole('alert').textContent).toBe('Choose at least one category.');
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
