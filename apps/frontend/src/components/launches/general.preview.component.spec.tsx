import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IntegrationContext,
  type IntegrationContextType,
} from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { GeneralPreviewComponent } from './general.preview.component';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const mention = (id: string, label: string) =>
  `<span data-mention-id="${id}">${label}</span>`;

const renderPreview = (
  content: string,
  maximumCharacters = 10000
): HTMLElement => {
  const value: IntegrationContextType = {
    integration: {
      id: 'channel-1',
      identifier: 'facebook',
      name: 'Test page',
      display: '@testpage',
      picture: null,
    } as IntegrationContextType['integration'],
    value: [{ content, id: 'post-1', image: [] }],
    date: newDayjs(),
    allIntegrations: [],
  };

  const { container } = render(
    <IntegrationContext.Provider value={value}>
      <GeneralPreviewComponent maximumCharacters={maximumCharacters} />
    </IntegrationContext.Provider>
  );

  return container;
};

describe('GeneralPreviewComponent mentions', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders every mention in a post that mentions two people', () => {
    const container = renderPreview(
      `<p>Hi ${mention('1', '@One')} and ${mention('2', '@Two')} bye</p>`
    );

    expect(screen.getByText('@One')).toBeTruthy();
    expect(screen.getByText('@Two')).toBeTruthy();
    expect(container.textContent).toContain('@One and @Two');
    expect(container.textContent).not.toContain('[[[');
    expect(container.textContent).not.toContain(']]]');
  });

  it('renders a mention that falls in the cropped tail', () => {
    const container = renderPreview(`<p>Hello ${mention('1', '@One')}</p>`, 6);

    expect(screen.getByText('@One')).toBeTruthy();
    expect(container.textContent).not.toContain('[[[');
  });

  it('keeps a mention intact when the crop boundary falls inside it', () => {
    const container = renderPreview(`<p>Hi ${mention('1', '@One')}</p>`, 6);

    expect(screen.getByText('@One')).toBeTruthy();
    expect(container.textContent).not.toContain('[[[');
    expect(container.textContent).not.toContain(']]]');
  });
});
