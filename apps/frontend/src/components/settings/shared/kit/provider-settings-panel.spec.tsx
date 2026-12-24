import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { aiDescriptor } from './descriptors/ai.descriptor';

const mockOpenModal = vi.fn();
const mockT = vi.fn((key: string, fallback?: string, opts?: Record<string, string>) => {
  let out = fallback ?? key;
  for (const [name, value] of Object.entries(opts ?? {})) {
    out = out.replace(new RegExp(`\\{\\{${name}\\}\\}`, 'g'), value);
  }
  return out;
});

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal }),
}));

vi.mock('@postmill-ai/frontend/components/shared/provider-icon', () => ({
  default: ({ name }: { name: string }) => <span aria-hidden="true">{name.slice(0, 2)}</span>,
}));

vi.mock('./use-provider-surface', () => ({
  useProviderSurface: () => ({
    data: {
      rows: [
        {
          id: 'google',
          identifier: 'google',
          name: 'Google Gemini',
          isConfigured: false,
          isPrimary: false,
          enabled: true,
          capabilities: ['text', 'image', 'vision', 'embeddings', 'tools'],
          version: 'v1',
          meta: {},
        },
        {
          id: 'openai',
          identifier: 'openai',
          name: 'OpenAI',
          isConfigured: false,
          isPrimary: false,
          enabled: true,
          capabilities: ['text', 'image', 'vision'],
          version: 'v1',
          meta: {},
        },
        {
          id: 'openrouter',
          identifier: 'openrouter',
          name: 'OpenRouter',
          isConfigured: false,
          isPrimary: false,
          enabled: true,
          capabilities: ['text', 'hub'],
          version: 'v1',
          meta: {},
        },
      ],
    },
    error: undefined as undefined,
    mutate: vi.fn(),
    setPrimary: vi.fn(),
    toggle: vi.fn(),
    remove: vi.fn(),
    save: vi.fn(),
    test: vi.fn(),
  }),
}));

vi.mock('../use-provider-catalog', () => ({
  useProviderCatalog: () => ({
    data: [
      {
        providerId: 'google',
        version: 'v1',
        displayName: 'Google Gemini',
        status: 'active',
        freeTier: true,
        keysUrl: 'https://aistudio.google.com/apikey',
        costNote: 'Free tier covers light use; after that you pay Google directly.',
        setupSteps: ['Open AI Studio', 'Create a key', 'Copy it', 'Paste it into Postmill'],
      },
      {
        providerId: 'openai',
        version: 'v1',
        displayName: 'OpenAI',
        status: 'active',
        featured: true,
        featuredSortOrder: 1,
        freeTier: false,
      },
      {
        providerId: 'openrouter',
        version: 'v1',
        displayName: 'OpenRouter',
        status: 'active',
        featured: true,
        featuredSortOrder: 2,
        freeTier: true,
      },
    ],
  }),
}));

import { ProviderSettingsPanel } from './provider-settings-panel';

describe('ProviderSettingsPanel setup presentation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows one validated free-tier recommendation and pre-selection key guidance', () => {
    render(
      <ProviderSettingsPanel
        descriptor={aiDescriptor}
        presentation="setup"
        recommendedProviderId="google"
        hideHeader
      />,
    );

    expect(screen.getByText('Google Gemini')).toBeDefined();
    expect(screen.queryByText('OpenAI')).toBeNull();
    expect(screen.queryByText('OpenRouter')).toBeNull();
    expect(screen.getAllByText('Not sure? Start here')).toHaveLength(1);
    expect(screen.getByText('Writes posts')).toBeDefined();
    expect(screen.getByText('Makes images')).toBeDefined();
    expect(screen.getByText('Reads images')).toBeDefined();
    expect(screen.getByText('Get a free Google Gemini key')).toBeDefined();
    expect(screen.getByRole('link', { name: /get my key/i }).getAttribute('href')).toBe(
      'https://aistudio.google.com/apikey',
    );
    expect(screen.getByText(/Free tier covers light use/)).toBeDefined();

    const details = screen.getByText('More details').closest('details')!;
    expect(details.hasAttribute('open')).toBe(false);
    expect(screen.getByText('Embeddings')).toBeDefined();
    expect(screen.getByText('v1')).toBeDefined();
  });

  it('reveals the full list behind Other providers without adding another recommendation', () => {
    render(
      <ProviderSettingsPanel
        descriptor={aiDescriptor}
        presentation="setup"
        recommendedProviderId="google"
        hideHeader
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Other providers' }));

    expect(screen.getByText('OpenAI')).toBeDefined();
    expect(screen.getByText('OpenRouter')).toBeDefined();
    expect(screen.getAllByText('Not sure? Start here')).toHaveLength(1);
    expect(screen.queryByText('Featured')).toBeNull();
    expect(screen.queryByText('Easiest to start')).toBeNull();
  });

  it('does not mark a provider that lacks a free tier', () => {
    render(
      <ProviderSettingsPanel
        descriptor={aiDescriptor}
        presentation="setup"
        recommendedProviderId="openai"
        hideHeader
      />,
    );

    expect(screen.queryByText('Not sure? Start here')).toBeNull();
    expect(screen.queryByText('Get my key')).toBeNull();
  });

  it('keeps technical chips, versions, and featured badges in the default Settings presentation', () => {
    render(<ProviderSettingsPanel descriptor={aiDescriptor} hideHeader />);

    expect(screen.getByText('OpenAI')).toBeDefined();
    expect(screen.getByText('OpenRouter')).toBeDefined();
    expect(screen.getAllByText('Text').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Embeddings').length).toBeGreaterThan(0);
    expect(screen.getByText('Hub')).toBeDefined();
    expect(screen.getAllByText('v1')).toHaveLength(3);
    expect(screen.getAllByText('Featured')).toHaveLength(2);
    expect(screen.getAllByText('Easiest to start')).toHaveLength(2);
    expect(screen.queryByText('Writes posts')).toBeNull();
    expect(screen.queryByText('More details')).toBeNull();
    expect(screen.queryByText('Get a free Google Gemini key')).toBeNull();
  });
});
