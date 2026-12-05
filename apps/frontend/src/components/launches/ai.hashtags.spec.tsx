import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiHashtags } from './ai.hashtags';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  show: vi.fn(),
  refresh: vi.fn(),
  decide: vi.fn(),
  aiActive: true as boolean | undefined,
  brandId: 'brand-1' as string | null,
  savedSets: [] as any[],
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, string>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replace(`{{${key}}}`, value),
      fallback
    ),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.show }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  AI_SETUP_HREF: '/settings/ai/llm-providers',
  useAiUtilityActive: () => mocks.aiActive,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => true,
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: mocks.decide }),
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => unknown) =>
    selector({ brandId: mocks.brandId }),
}));
vi.mock('./use-brand-hashtag-sets', () => ({
  useBrandHashtagSets: () => ({
    data: mocks.savedSets,
    error: undefined,
    isLoading: false,
    mutate: mocks.refresh,
  }),
}));
vi.mock('@postmill-ai/frontend/components/ai/ai-error-display', () => ({
  AiErrorDisplay: () => null,
}));
vi.mock('react-use-cookie', () => ({ default: () => ['dark'] }));

const openPopover = (props: Partial<Parameters<typeof AiHashtags>[0]> = {}) => {
  const onSelect = vi.fn();
  render(
    <AiHashtags
      content="Our launch is Friday"
      platform="x"
      onSelect={onSelect}
      {...props}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Hashtags' }));
  return { onSelect };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.aiActive = true;
  mocks.brandId = 'brand-1';
  mocks.savedSets = [];
  mocks.refresh.mockResolvedValue([]);
});

afterEach(cleanup);

describe('AiHashtags', () => {
  it('prefills the post and adds normalized manual tags', () => {
    const { onSelect } = openPopover();
    expect(screen.getByDisplayValue('Our launch is Friday')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('#launch #product #socialmedia'), {
      target: { value: '#Launch #launch, #day_2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add to post' }));

    expect(onSelect).toHaveBeenCalledWith(['Launch', 'day_2']);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('adds selected AI suggestions with onSelect', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ hashtags: ['#launch', 'launch', '#day_2'] }),
    });
    const { onSelect } = openPopover();
    const ai = screen.getByRole('region', { name: 'AI suggestions' });

    fireEvent.click(within(ai).getByRole('button', { name: 'Generate Hashtags' }));
    fireEvent.click(await within(ai).findByRole('button', { name: '#launch' }));
    fireEvent.click(within(ai).getByRole('button', { name: '#day_2' }));
    fireEvent.click(within(ai).getByRole('button', { name: 'Add to post' }));

    expect(mocks.fetch).toHaveBeenCalledWith('/ai/hashtags', {
      method: 'POST',
      body: JSON.stringify({ content: 'Our launch is Friday', platform: 'twitter' }),
    });
    expect(onSelect).toHaveBeenCalledWith(['launch', 'day_2']);
  });

  it('keeps manual actions and saved sets available when AI is off', () => {
    mocks.aiActive = false;
    mocks.savedSets = [{ id: 'set-1', name: 'Launch', hashtags: ['one', 'two'] }];
    const { onSelect } = openPopover();

    expect(screen.getByText(/No AI provider is connected/)).toBeTruthy();
    expect(screen.getByPlaceholderText('#launch #product #socialmedia')).toBeTruthy();
    const saved = screen.getByRole('region', { name: 'Saved sets' });
    fireEvent.click(within(saved).getByRole('button', { name: 'Add to post' }));
    expect(onSelect).toHaveBeenCalledWith(['one', 'two']);
  });

  it('explains that saved sets need a brand without hiding manual entry', () => {
    mocks.brandId = null;
    mocks.aiActive = false;
    openPopover();
    expect(screen.getByText(/Choose a Brand above/)).toBeTruthy();
    expect(screen.getByPlaceholderText('#launch #product #socialmedia')).toBeTruthy();
  });

  it('creates a normalized saved set and refreshes the brand cache', async () => {
    mocks.aiActive = false;
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ id: 'set-1' }) });
    openPopover();

    fireEvent.change(screen.getByPlaceholderText('#launch #product #socialmedia'), {
      target: { value: '#one #two' },
    });
    fireEvent.change(screen.getByPlaceholderText('Launch hashtags'), {
      target: { value: ' Launch set ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save manual tags as set' }));

    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
    expect(mocks.fetch).toHaveBeenCalledWith('/brands/brand-1/hashtag-sets', {
      method: 'POST',
      body: JSON.stringify({ name: 'Launch set', hashtags: ['one', 'two'] }),
    });
  });

  it('shows why moving is unavailable and does not call the action', () => {
    const onMove = vi.fn();
    openPopover({
      onMoveToFirstComment: onMove,
      moveDisabledReason: 'First comments are not supported for: TikTok',
    });
    const button = screen.getByRole('button', { name: 'Move to first comment' });
    expect(button).toHaveProperty('disabled', true);
    expect(screen.getByText('First comments are not supported for: TikTok')).toBeTruthy();
    fireEvent.click(button);
    expect(onMove).not.toHaveBeenCalled();
  });

  it('runs the move action and closes after success', () => {
    const { onSelect } = openPopover({ onMoveToFirstComment: () => true });
    fireEvent.click(screen.getByRole('button', { name: 'Move to first comment' }));
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
