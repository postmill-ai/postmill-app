import { render, fireEvent, screen } from '@testing-library/react';
import { RepliesFilterBar } from './replies.filter.bar';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/channel-filter-select',
  () => ({ ChannelFilterSelect: () => <div /> })
);
vi.mock(
  '@postmill-ai/frontend/components/launches/campaign-filter-select',
  () => ({ CampaignFilterSelect: () => <div /> })
);

const props = {
  onStatusChange: vi.fn(),
  integrations: [] as never[],
  selectedChannels: [] as never[],
  onChannelsChange: vi.fn(),
  campaigns: [] as never[],
  selectedCampaigns: [] as never[],
  onCampaignsChange: vi.fn(),
  brands: [] as never[],
  selectedBrands: [] as never[],
  onBrandsChange: vi.fn(),
  teamMembers: [] as never[],
  onAssigneeChange: vi.fn(),
  unreadOnly: false,
  onUnreadChange: vi.fn(),
  onSentimentChange: vi.fn(),
  onPriorityChange: vi.fn(),
};

describe('RepliesFilterBar', () => {
  it('shows a visible focus indicator on the unread-only switch', () => {
    const view = render(<RepliesFilterBar {...props} />);

    fireEvent.click(view.getByRole('button', { name: 'Filter' }));

    const checkbox = screen.getByRole('checkbox', { name: 'Unread only' });
    const track = checkbox.parentElement?.querySelector('div');

    expect(track?.className).toContain('peer-focus-visible:ring-2');
    expect(track?.className).toContain('peer-focus-visible:ring-btnPrimary');
    expect(track?.className).not.toContain('peer-focus:outline-hidden');
  });
});
