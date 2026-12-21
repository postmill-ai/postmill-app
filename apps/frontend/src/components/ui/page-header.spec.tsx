import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { PageHeader } from './page-header';

afterEach(cleanup);

describe('PageHeader', () => {
  it('renders the title as the page heading when given one', () => {
    render(<PageHeader title="Billing" description="Plans and invoices" />);

    expect(screen.getByRole('heading', { level: 1, name: 'Billing' })).toBeTruthy();
    expect(screen.getByText('Plans and invoices')).toBeTruthy();
  });

  it('leaves the heading out when the app header already names the page', () => {
    render(<PageHeader description="Comments from every channel" action={<button>Sync now</button>} />);

    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.getByText('Comments from every channel')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeTruthy();
  });
});
