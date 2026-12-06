import React from 'react';
import dayjs from 'dayjs';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: any) => selector({ current: 'channel-1' }),
}));

vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (value: string) => value }),
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: (props: any) => (
    // eslint-disable-next-line @next/next/no-img-element -- test mock
    <img alt="" {...props} />
  ),
}));

vi.mock('@postmill-ai/react/helpers/video.or.image', () => ({
  VideoOrImage: () => <div />,
}));

vi.mock('@postmill-ai/helpers/utils/count.length', () => ({
  textSlicer: (_identifier: string, _maximum: number, content: string) => ({
    start: 0,
    end: content.length,
  }),
}));

vi.mock('@postmill-ai/helpers/utils/strip.html.validation', () => ({
  stripHtmlValidation: (_type: string, content: string) => content,
}));

vi.mock('@postmill-ai/frontend/components/shared/safe-content', () => ({
  SafeContent: ({ content }: { content: string }) => (
    <div data-testid="safe-content">{content}</div>
  ),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));

import { IntegrationContext } from './helpers/use.integration';
import { GeneralPreviewComponent } from './general.preview.component';

describe('GeneralPreviewComponent', () => {
  it('lets a long account header wrap without trapping its height at one line', () => {
    const accountName = 'Sunny Bakery Community and Neighborhood Café';
    render(
      <IntegrationContext.Provider
        value={{
          date: dayjs(),
          integration: {
            id: 'channel-1',
            identifier: 'bluesky',
            name: accountName,
            display: '@sunny-bakery.example',
          } as any,
          allIntegrations: [],
          value: [
            { id: 'post-1', content: 'Fresh bread, fresh feed.', image: [] },
          ],
        }}
      >
        <GeneralPreviewComponent maximumCharacters={300} />
      </IntegrationContext.Provider>,
    );

    const name = screen.getByText(accountName);
    const header = name.parentElement!;
    expect(header.classList.contains('flex-wrap')).toBe(true);
    expect(name.classList.contains('min-h-[22px]')).toBe(true);
    expect(name.classList.contains('h-[22px]')).toBe(false);
    expect(name.classList.contains('wrap-break-word')).toBe(true);
    expect(
      header.compareDocumentPosition(screen.getByTestId('safe-content')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
