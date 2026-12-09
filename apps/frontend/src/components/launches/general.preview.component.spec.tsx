import 'reflect-metadata';
import React from 'react';
import dayjs from 'dayjs';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntegrationContext } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { GeneralPreviewComponent } from './general.preview.component';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

describe('GeneralPreviewComponent caption wrapping', () => {
  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('renders the full caption with wrapping classes and preserved line breaks', () => {
    const longCaption = 'Long caption text '.repeat(20).trim();
    const longUrl = `https://example.com/${'path/'.repeat(40)}segment`;
    const content = `<p>${longCaption}</p><p>First line\n\n${longUrl}</p>`;

    const { container } = render(
      <IntegrationContext.Provider
        value={{
          date: dayjs(),
          integration: undefined,
          allIntegrations: [],
          value: [{ id: 'caption', content }],
        }}
      >
        <GeneralPreviewComponent />
      </IntegrationContext.Provider>
    );

    const preview = container.querySelector('.preview');
    expect(preview).not.toBeNull();
    expect(Array.from(preview?.classList ?? [])).toEqual(
      expect.arrayContaining(['text-wrap', 'whitespace-pre-wrap', 'break-words'])
    );
    expect(preview?.classList.contains('whitespace-pre')).toBe(false);
    expect(preview?.parentElement?.classList.contains('min-w-0')).toBe(true);
    expect(preview?.textContent).toContain(longCaption);
    expect(preview?.textContent).toContain(`First line\n\n${longUrl}`);
  });
});
