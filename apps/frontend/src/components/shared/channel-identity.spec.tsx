import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  ChannelIdentity,
  formatChannelCompactLabel,
} from './channel-identity';

describe('ChannelIdentity', () => {
  it('renders the platform before the account name', () => {
    render(
      <ChannelIdentity
        identifier="x"
        providerName="X"
        accountName="Postmill AI"
      />
    );

    const platform = screen.getByText('X');
    const account = screen.getByText('Postmill AI');
    expect(
      platform.compareDocumentPosition(account) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(screen.getByAltText('X')).toBeTruthy();
  });

  it('distinguishes same-named accounts in compact form', () => {
    render(
      <>
        <ChannelIdentity
          variant="compact"
          identifier="instagram"
          providerName="Instagram"
          accountName="Postmill AI"
        />
        <ChannelIdentity
          variant="compact"
          identifier="x"
          providerName="X"
          accountName="Postmill AI"
        />
      </>
    );

    expect(screen.getByText('Instagram · Postmill AI')).toBeTruthy();
    expect(screen.getByText('X · Postmill AI')).toBeTruthy();
  });

  it('uses an unavailable-platform fallback instead of a raw identifier', () => {
    render(
      <ChannelIdentity
        identifier="removed-provider"
        accountName="Postmill AI"
      />
    );

    expect(screen.getByText('Unavailable platform')).toBeTruthy();
    expect(screen.queryByText('removed-provider')).toBeNull();
  });
});

describe('formatChannelCompactLabel', () => {
  it('includes the account only when requested', () => {
    const channel = { providerName: 'Instagram', accountName: 'Postmill AI' };
    expect(formatChannelCompactLabel(channel)).toBe('Instagram · Postmill AI');
    expect(formatChannelCompactLabel(channel, false)).toBe('Instagram');
  });
});
