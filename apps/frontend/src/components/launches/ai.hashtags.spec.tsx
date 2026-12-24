import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import i18next from 'i18next';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';
import { Component as ModalComponent } from '../layout/new-modal';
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
vi.mock('@postmill-ai/frontend/components/layout/new-modal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@postmill-ai/frontend/components/layout/new-modal')>()),
  useDecisionModal: () => ({ open: mocks.decide }),
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => unknown) =>
    selector({ brandId: mocks.brandId }),
}));
vi.mock('./use-brand-hashtag-sets', () => ({
  useBrandHashtagSets: () => ({
    data: mocks.savedSets,
    error: undefined as undefined,
    isLoading: false,
    mutate: mocks.refresh,
  }),
}));
vi.mock('@postmill-ai/frontend/components/ai/ai-error-display', () => ({
  AiErrorDisplay: (): null => null,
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
  mocks.aiActive = false;
  mocks.brandId = 'brand-1';
  mocks.savedSets = [];
  mocks.refresh.mockResolvedValue([]);
});

afterEach(cleanup);

describe('AiHashtags', () => {
  it('prefills the post and adds normalized manual tags', () => {
    mocks.aiActive = true;
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ hashtags: [] as never[] }) });
    const { onSelect } = openPopover();
    expect(screen.getByDisplayValue('Our launch is Friday')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('#launch #product #socialmedia'), {
      target: { value: '#Launch #launch, #day_2 #cafe #100DaysOfCode' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add to post' }));

    expect(onSelect).toHaveBeenCalledWith([
      'Launch',
      'day_2',
      'cafe',
      '100DaysOfCode',
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('adds preselected AI suggestions in two clicks', async () => {
    mocks.aiActive = true;
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        hashtags: ['#launch', 'launch', '#day_2', '#cafe', '#100DaysOfCode'],
      }),
    });
    const { onSelect } = openPopover();
    const ai = screen.getByRole('region', { name: 'AI suggestions' });

    fireEvent.click(await within(ai).findByRole('button', { name: 'Add to post' }));

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith('/ai/hashtags', {
      method: 'POST',
      body: JSON.stringify({ content: 'Our launch is Friday', platform: 'twitter' }),
    });
    expect(onSelect).toHaveBeenCalledWith([
      'launch',
      'day_2',
      'cafe',
      '100DaysOfCode',
    ]);
  });

  it('allows deselecting automatic suggestions', async () => {
    mocks.aiActive = true;
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ hashtags: ['#launch', '#day_2'] }),
    });
    const { onSelect } = openPopover();
    const ai = screen.getByRole('region', { name: 'AI suggestions' });

    fireEvent.click(await within(ai).findByRole('button', { name: '#launch' }));
    fireEvent.click(within(ai).getByRole('button', { name: 'Add to post' }));
    expect(onSelect).toHaveBeenCalledWith(['day_2']);
  });

  it('regenerates explicitly without repeating the automatic request', async () => {
    mocks.aiActive = true;
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ hashtags: ['#launch'] }),
    });
    openPopover();
    const ai = screen.getByRole('region', { name: 'AI suggestions' });
    await within(ai).findByRole('button', { name: '#launch' });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    fireEvent.click(within(ai).getByRole('button', { name: 'Generate Hashtags' }));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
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
      target: { value: '#one #two #cafe #100DaysOfCode' },
    });
    fireEvent.change(screen.getByPlaceholderText('Launch hashtags'), {
      target: { value: ' Launch set ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save manual tags as set' }));

    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
    expect(mocks.fetch).toHaveBeenCalledWith('/brands/brand-1/hashtag-sets', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Launch set',
        hashtags: ['one', 'two', 'cafe', '100DaysOfCode'],
      }),
    });
  });

  it('rejects duplicate names and the per-brand cap before saving', async () => {
    mocks.savedSets = [{ id: 'set-1', name: 'Launch', hashtags: ['one'] }];
    openPopover();
    fireEvent.change(screen.getByPlaceholderText('#launch #product #socialmedia'), {
      target: { value: '#two' },
    });
    fireEvent.change(screen.getByPlaceholderText('Launch hashtags'), {
      target: { value: 'Launch' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save manual tags as set' }));
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith(
      'A saved set with this name already exists',
      'warning'
    );

    cleanup();
    vi.clearAllMocks();
    mocks.savedSets = Array.from({ length: 100 }, (_, index) => ({
      id: `set-${index}`,
      name: `Set ${index}`,
      hashtags: ['one'],
    }));
    openPopover();
    fireEvent.change(screen.getByPlaceholderText('#launch #product #socialmedia'), {
      target: { value: '#two' },
    });
    fireEvent.change(screen.getByPlaceholderText('Launch hashtags'), {
      target: { value: 'New set' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save manual tags as set' }));
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith(
      'A brand can have at most 100 saved sets',
      'warning'
    );
  });

  it('localizes a duplicate-name conflict from a racing save', async () => {
    mocks.fetch.mockResolvedValue({ ok: false, status: 409, json: async () => ({}) });
    openPopover();
    fireEvent.change(screen.getByPlaceholderText('#launch #product #socialmedia'), {
      target: { value: '#one' },
    });
    fireEvent.change(screen.getByPlaceholderText('Launch hashtags'), {
      target: { value: 'Launch' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save manual tags as set' }));
    await waitFor(() => expect(mocks.show).toHaveBeenCalledWith(
      'A saved set with this name already exists',
      'warning'
    ));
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

  it('shows the first-comment destination after a successful move', () => {
    const { onSelect } = openPopover({
      onMoveToFirstComment: () => ({ channels: ["Q4 & Mom's picks"] }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Move to first comment' }));
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain("Q4 & Mom's picks");
  });

  it('stays open on inner scroll, closes on outer scroll and resize', () => {
    mocks.savedSets = Array.from({ length: 6 }, (_, index) => ({
      id: `set-${index}`,
      name: `Set ${index}`,
      hashtags: ['one'],
    }));
    openPopover();
    const dialog = screen.getByRole('dialog');
    const saved = screen.getByRole('region', { name: 'Saved sets' });
    const list = saved.querySelector('.overflow-y-auto')!;
    const manual = screen.getByPlaceholderText('#launch #product #socialmedia');
    fireEvent.change(manual, { target: { value: '#draft' } });

    fireEvent.scroll(list);
    fireEvent.scroll(dialog);
    fireEvent.scroll(manual);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(manual).toHaveProperty('value', '#draft');

    fireEvent.scroll(window);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Hashtags' }));
    fireEvent.resize(window);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes only the hashtags popover on the first Escape and the modal on the second', () => {
    const closeModal = vi.fn();
    render(
      <ModalComponent
        closeModal={closeModal}
        zIndex={200}
        isLast={true}
        modal={{
          id: 'composer',
          title: 'Composer',
          children: (
            <AiHashtags
              content="Our launch is Friday"
              platform="x"
              onSelect={vi.fn()}
            />
          ),
        }}
      />
    );

    const trigger = screen.getByRole('button', { name: 'Hashtags' });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Hashtags' }), {
      key: 'Escape',
      code: 'Escape',
    });

    expect(screen.queryByRole('dialog', { name: 'Hashtags' })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(screen.getByRole('dialog', { name: 'Composer' })).toBeTruthy();
    expect(closeModal).not.toHaveBeenCalled();

    fireEvent.keyDown(trigger, { key: 'Escape', code: 'Escape' });
    expect(closeModal).toHaveBeenCalledTimes(1);
    expect(closeModal).toHaveBeenCalledWith('composer');
  });

  it('opens AI setup in a new tab', () => {
    openPopover();
    const link = screen.getByRole('link', { name: 'Connect an AI provider' });
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noreferrer');
  });

  it.each([
    ['linkedin-page', 'linkedin', 'LinkedIn'],
    ['new-network', 'new-network', 'New Network'],
    ['mastodon', 'mastodon', 'Mastodon'],
    ['global', 'instagram', 'Instagram'],
    ['x', 'twitter', 'X'],
  ])('maps the %s platform to %s', async (platform, expected, label) => {
    mocks.aiActive = true;
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ hashtags: [] as never[] }) });
    openPopover({ platform });
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('option', { name: label })).toHaveProperty(
      'value',
      expected
    );
    expect(mocks.fetch).toHaveBeenCalledWith('/ai/hashtags', {
      method: 'POST',
      body: JSON.stringify({ content: 'Our launch is Friday', platform: expected }),
    });
  });

  it('does not automatically generate without content', () => {
    mocks.aiActive = true;
    openPopover({ content: '' });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Generate Hashtags' })).toBeTruthy();
  });

  it('does not automatically generate with AI off', () => {
    openPopover();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Connect an AI provider' })).toBeTruthy();
  });
});


describe('hashtag translations', () => {
  const requiredKeys = [
    'add_at_least_one_hashtag',
    'add_to_post',
    'ai_suggestions',
    'choose_brand_for_saved_sets',
    'connect_ai_provider',
    'delete_hashtag_set',
    'delete_hashtag_set_description',
    'failed_to_delete_hashtag_set',
    'failed_to_load_saved_sets',
    'failed_to_save_hashtag_set',
    'first_comment_unsupported_channels',
    'hashtag_set_deleted',
    'hashtag_set_saved',
    'hashtags_moved',
    'hashtags_placeholder',
    'manual_hashtags',
    'move_to_first_comment',
    'no_ai_provider_for_hashtags',
    'no_trailing_hashtags',
    'save_manual_as_set',
    'saved_set_requires_name_and_tags',
    'saved_sets',
    'select_channel_for_first_comment',
    'set_name',
    'set_name_placeholder',
    'update_set',
    'hashtags',
    'generate_hashtags',
    'copy_selected',
    'please_enter_content',
    'hashtags_moved_destination',
    'first_comment_overridden_channels',
    'hashtag_set_name_exists',
    'hashtag_set_limit_reached',
  ];
  const localeRoot = path.resolve(
    __dirname,
    '../../../../../libraries/react-shared-libraries/src/translation/locales'
  );
  const readCatalog = (locale: string) => JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;
  const english = readCatalog('en');
  const placeholders = (value: string) => [...value.matchAll(/{{([^}]+)}}/g)]
    .map((match) => match[1])
    .sort();

  it('has an English entry for every required key', () => {
    expect(Object.keys(english)).toEqual(expect.arrayContaining(requiredKeys));
  });

  it.each(SUPPORTED_LANGUAGES)('%s has nonempty values and matching placeholders', (locale) => {
    const catalog = readCatalog(locale);
    for (const key of requiredKeys) {
      expect(catalog[key]?.trim(), `${locale}:${key}`).toBeTruthy();
      expect(placeholders(catalog[key]), `${locale}:${key}`).toEqual(
        placeholders(english[key])
      );
    }
  });

  it('does not HTML-escape user and account names in plain-text messages', async () => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: 'en',
      resources: { en: { translation: english } },
    });

    expect(instance.t('delete_hashtag_set_description', {
      name: "Q4 & Mom's picks",
      interpolation: { escapeValue: false },
    })).toBe("Delete “Q4 & Mom's picks”? This cannot be undone.");
    expect(instance.t('first_comment_unsupported_channels', {
      channels: "A & B's channels",
      interpolation: { escapeValue: false },
    })).toBe("First comments are not supported for: A & B's channels");
    expect(instance.t('hashtags_moved_destination', {
      channels: "A & B's channels",
      interpolation: { escapeValue: false },
    })).toBe("Added to First comment settings for: A & B's channels");
  });
});
