import { render, screen } from '@testing-library/react';
import { InformationComponent } from './information.component';

const h = vi.hoisted(() => ({ state: {} as any }));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: any) => selector(h.state),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: () => null,
}));

const integration = {
  id: 'x-1',
  identifier: 'x',
  name: 'Postmill account',
  stripLinks: false,
};

const renderInformation = ({
  totalChars = 20,
  totalAllowedChars = 280,
  isPicture = false,
  text,
  stripLinks = false,
}: {
  totalChars?: number;
  totalAllowedChars?: number;
  isPicture?: boolean;
  text?: string;
  stripLinks?: boolean;
} = {}) => {
  const channel = { ...integration, stripLinks };
  h.state = {
    current: 'global',
    selectedIntegrations: [{ integration: channel }],
    integrations: [channel],
    internal: [],
  };

  return render(
    <InformationComponent
      chars={{ [channel.id]: 280 }}
      totalChars={totalChars}
      totalAllowedChars={totalAllowedChars}
      isPicture={isPicture}
      text={text}
    />
  );
};

describe('InformationComponent validity tooltip', () => {
  it('reports when the post is ready', () => {
    renderInformation();

    const status = screen.getByRole('img', { name: 'Ready to post' });
    expect(status.getAttribute('data-tooltip-id')).toBe('tooltip');
    expect(status.getAttribute('data-tooltip-content')).toBe('Ready to post');
  });

  it('reports empty content as the blocking reason', () => {
    renderInformation({ totalChars: 0 });

    expect(
      screen.getByRole('img', {
        name: 'Your post should have at least one character or one image.',
      })
    ).toBeTruthy();
  });

  it('names channels over their character limit', () => {
    renderInformation({ totalChars: 281, totalAllowedChars: 280 });

    expect(
      screen.getByRole('img', {
        name: 'post is too long, please fix it: Postmill account',
      })
    ).toBeTruthy();
  });

  it('reports link stripping with the affected account', () => {
    renderInformation({
      text: 'https://example.com',
      stripLinks: true,
    });

    expect(
      screen.getByRole('img', {
        name: 'Links will be removed from: Postmill account',
      })
    ).toBeTruthy();
  });
});
