import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { BrandVoice } from './brand-voice';

const fetchMock = vi.fn();
const toasterShow = vi.fn();
let mockBrandUpdateAllowed = true;

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toasterShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, any>) =>
    Object.entries(params || {})
      .filter(([key]) => key !== 'interpolation')
      .reduce((text, [key, value]) => {
        const raw = String(value);
        const escaped = params?.interpolation?.escapeValue === false
          ? raw
          : raw.replaceAll('&', '&amp;').replaceAll("'", '&#39;').replaceAll('/', '&#x2F;');
        return text.replaceAll(`{{${key}}}`, escaped);
      }, fallback),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => mockBrandUpdateAllowed,
  }),
}));
vi.mock('@postmill-ai/react/form/slider', () => ({
  Slider: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <button aria-label="Use this brand voice" onClick={() => onChange(value === 'on' ? 'off' : 'on')}>
      {value}
    </button>
  ),
}));

const channels = [
  {
    id: 'instagram-1',
    name: 'Postmill AI',
    display: 'instagram-profile',
    identifier: 'instagram-standalone',
    providerName: 'Instagram',
  },
  {
    id: 'linkedin-1',
    name: 'Postmill AI',
    display: 'linkedin-profile',
    identifier: 'linkedin-page',
    providerName: 'LinkedIn',
  },
  {
    id: 'disabled-1',
    name: 'Disabled Account',
    display: 'disabled-profile',
    identifier: 'x',
    providerName: 'X',
    disabled: true,
  },
  {
    id: 'fallback-1',
    name: '',
    display: 'Profile fallback',
    identifier: 'threads',
    providerName: null,
  },
  {
    id: 'unnamed-1',
    name: '',
    display: '',
    identifier: 'bluesky',
    providerName: 'Bluesky',
  },
  {
    id: 'special-1',
    name: "Postmill & Co's",
    display: 'special-profile',
    identifier: 'x',
    providerName: 'X',
  },
];

const initial = {
  enabled: true,
  language: 'en',
  instructions: 'English base voice',
  platformInstructions: {
    'instagram-1': 'Instagram English',
    'disabled-1': 'Keep disabled',
    'removed-1': 'Keep removed',
    'fallback-1': 'Keep fallback',
    'unnamed-1': 'Keep unnamed',
  },
  languageProfiles: {
    en: {
      instructions: 'English base voice',
      overrides: {
        'instagram-1': 'Instagram English',
        'disabled-1': 'Keep disabled',
        'removed-1': 'Keep removed',
        'fallback-1': 'Keep fallback',
        'unnamed-1': 'Keep unnamed',
      },
    },
    fr: {
      instructions: 'Voix française',
      overrides: {
        'linkedin-1': 'LinkedIn français',
        'removed-1': 'Conserver le canal supprimé',
      },
    },
  },
};

const response = (body: unknown, ok = true) => ({ ok, json: async () => body });

const renderVoice = (profile: any = initial) => {
  fetchMock.mockImplementation((url: string, options?: { method?: string }) => {
    if (url === '/integrations/list') return Promise.resolve(response({ integrations: channels }));
    if (options?.method === 'PUT') return Promise.resolve(response({}));
    return Promise.resolve(response({}));
  });
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <BrandVoice brandId="brand-1" initial={profile} />
    </SWRConfig>,
  );
};

const channelPicker = () => screen.getByRole('combobox', { name: 'Select Channel' });

const selectByKeyboard = async (query: string, instructionsLabel: string) => {
  const picker = channelPicker();
  fireEvent.focus(picker);
  fireEvent.click(picker);
  fireEvent.change(picker, { target: { value: query } });
  await screen.findByRole('listbox', { hidden: true, name: 'Select Channel' });
  fireEvent.keyDown(picker, { key: 'ArrowDown', code: 'ArrowDown' });
  fireEvent.keyDown(picker, { key: 'Enter', code: 'Enter' });
  expect(await screen.findByLabelText(instructionsLabel)).toBeTruthy();
};

const savedBody = () => {
  const call = fetchMock.mock.calls.find(([url, options]) =>
    url === '/brands/brand-1' && options?.method === 'PUT'
  );
  expect(call).toBeTruthy();
  return JSON.parse(call![1].body);
};

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView = vi.fn();
});

afterAll(() => vi.unstubAllGlobals());

beforeEach(() => {
  vi.clearAllMocks();
  mockBrandUpdateAllowed = true;
});

describe('BrandVoice channel overrides', () => {
  it('distinguishes duplicate account names and selects by account or platform with the keyboard', async () => {
    renderVoice();
    const picker = channelPicker();
    fireEvent.focus(picker);
    fireEvent.click(picker);
    fireEvent.change(picker, { target: { value: 'Postmill AI' } });

    const listbox = await screen.findByRole('listbox', { hidden: true, name: 'Select Channel' });
    expect(within(listbox).getByRole('option', { hidden: true, name: 'Instagram · Postmill AI' })).toBeTruthy();
    expect(within(listbox).getByRole('option', { hidden: true, name: 'LinkedIn · Postmill AI' })).toBeTruthy();
    expect(within(listbox).getByAltText('Instagram')).toBeTruthy();
    expect(within(listbox).getByAltText('LinkedIn')).toBeTruthy();
    expect(screen.queryByText(/instagram-standalone|linkedin-page/)).toBeNull();

    fireEvent.change(picker, { target: { value: 'linkedin' } });
    expect(await within(listbox).findByRole('option', { hidden: true, name: 'LinkedIn · Postmill AI' })).toBeTruthy();
    expect(within(listbox).queryByRole('option', { hidden: true, name: 'Instagram · Postmill AI' })).toBeNull();
    fireEvent.keyDown(picker, { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.keyDown(picker, { key: 'Enter', code: 'Enter' });

    expect(await screen.findByLabelText('Instructions for LinkedIn · Postmill AI')).toBeTruthy();
    expect(screen.queryByText(/&amp;|&#39;|&#x2F;/)).toBeNull();
  });

  it('excludes disabled channels, reports empty searches, and labels unavailable overrides safely', async () => {
    renderVoice();
    expect(await screen.findByText('Unavailable channel (removed-1)')).toBeTruthy();
    expect(await screen.findByText('X · Disabled Account')).toBeTruthy();
    expect(screen.getByText('(Disabled)')).toBeTruthy();
    expect(screen.getAllByText('Unavailable platform · Profile fallback')).toBeTruthy();
    expect(screen.getAllByText('Bluesky · Unnamed channel')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove Unavailable channel (removed-1) override' })).toBeTruthy();

    const picker = channelPicker();
    fireEvent.focus(picker);
    fireEvent.click(picker);
    fireEvent.change(picker, { target: { value: 'Disabled Account' } });
    expect(await screen.findByText('No channels found')).toBeTruthy();
    const listbox = screen.getByRole('listbox', { hidden: true, name: 'Select Channel' });
    expect(within(listbox).queryByText('Disabled Account')).toBeNull();

    fireEvent.change(picker, { target: { value: 'does not exist' } });
    expect(await screen.findByText('No channels found')).toBeTruthy();
  });

  it('keeps literal special characters in the editor label', async () => {
    renderVoice();
    await selectByKeyboard('X', "Instructions for X · Postmill & Co's");
    expect(screen.queryByText(/&amp;|&#39;|&#x2F;/)).toBeNull();
  });

  it('round-trips exact override ids across languages and save/reload without losing unavailable channels', async () => {
    const view = renderVoice();
    await selectByKeyboard('LinkedIn', 'Instructions for LinkedIn · Postmill AI');
    fireEvent.change(screen.getByLabelText('Instructions for LinkedIn · Postmill AI'), {
      target: { value: 'LinkedIn English updated' },
    });

    fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'fr' } });
    await selectByKeyboard('Instagram', 'Instructions for Instagram · Postmill AI');
    fireEvent.change(screen.getByLabelText('Instructions for Instagram · Postmill AI'), {
      target: { value: 'Instagram français' },
    });

    fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'en' } });
    await selectByKeyboard('LinkedIn', 'Instructions for LinkedIn · Postmill AI');
    expect(screen.getByLabelText('Instructions for LinkedIn · Postmill AI')).toHaveProperty(
      'value',
      'LinkedIn English updated',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/brands/brand-1',
      expect.objectContaining({ method: 'PUT' }),
    ));

    const body = savedBody();
    expect(body.language).toBe('en');
    expect(body.languageProfiles.en.overrides).toEqual({
      'instagram-1': 'Instagram English',
      'disabled-1': 'Keep disabled',
      'removed-1': 'Keep removed',
      'fallback-1': 'Keep fallback',
      'unnamed-1': 'Keep unnamed',
      'linkedin-1': 'LinkedIn English updated',
    });
    expect(body.languageProfiles.fr.overrides).toEqual({
      'linkedin-1': 'LinkedIn français',
      'removed-1': 'Conserver le canal supprimé',
      'instagram-1': 'Instagram français',
    });
    expect(body.platformInstructions).toEqual(body.languageProfiles.en.overrides);
    expect(body.instructions).toBe('English base voice');

    view.unmount();
    fetchMock.mockClear();
    renderVoice(body);
    expect(await screen.findByText('Unavailable channel (removed-1)')).toBeTruthy();
    expect(await screen.findByText('X · Disabled Account')).toBeTruthy();
    await selectByKeyboard('LinkedIn', 'Instructions for LinkedIn · Postmill AI');
    expect(screen.getByLabelText('Instructions for LinkedIn · Postmill AI')).toHaveProperty(
      'value',
      'LinkedIn English updated',
    );
    fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'fr' } });
    await selectByKeyboard('Instagram', 'Instructions for Instagram · Postmill AI');
    expect(screen.getByLabelText('Instructions for Instagram · Postmill AI')).toHaveProperty(
      'value',
      'Instagram français',
    );
  });

  it('keeps voice content readable without offering mutations to read-only roles', async () => {
    mockBrandUpdateAllowed = false;
    renderVoice();

    expect(await screen.findByText('Unavailable channel (removed-1)')).toBeTruthy();
    const instructions = screen.getByDisplayValue('English base voice');
    expect(instructions).toHaveProperty('readOnly', true);
    expect(screen.getByRole('combobox', { name: 'Language' })).toHaveProperty('disabled', false);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove Unavailable channel (removed-1) override' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Use this brand voice' }));
    expect(screen.getByRole('button', { name: 'Use this brand voice' }).textContent).toBe('on');
    expect(fetchMock).not.toHaveBeenCalledWith('/brands/brand-1', expect.objectContaining({ method: 'PUT' }));
  });
});

describe('BrandVoice channel fetch errors', () => {
  const renderVoiceWithFetch = (impl: any) => {
    fetchMock.mockImplementation(impl);
    return render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          dedupingInterval: 0,
          shouldRetryOnError: false,
        }}
      >
        <BrandVoice brandId="brand-1" initial={initial} />
      </SWRConfig>,
    );
  };

  it('shows the load error with a retry instead of an empty dropdown when the fetch fails', async () => {
    renderVoiceWithFetch((url: string) =>
      url === '/integrations/list'
        ? Promise.resolve(response(undefined, false))
        : Promise.resolve(response({})),
    );

    await waitFor(() =>
      expect(screen.getByText('Failed to load channels')).toBeTruthy(),
    );
    expect(screen.getByRole('alert').textContent).toContain('Failed to load channels');
    expect(
      screen.queryByRole('combobox', { name: 'Select Channel' }),
    ).toBeNull();

    fetchMock.mockImplementation((url: string) =>
      url === '/integrations/list'
        ? Promise.resolve(response({ integrations: channels }))
        : Promise.resolve(response({})),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: 'Select Channel' }),
      ).toBeTruthy(),
    );
    expect(screen.queryByText('Failed to load channels')).toBeNull();

    const picker = channelPicker();
    fireEvent.focus(picker);
    fireEvent.click(picker);
    fireEvent.change(picker, { target: { value: 'LinkedIn' } });
    expect(
      await screen.findByRole('option', {
        hidden: true,
        name: 'LinkedIn · Postmill AI',
      }),
    ).toBeTruthy();
  });

  it('keeps the rest of the form usable when channels fail to load', async () => {
    renderVoiceWithFetch((url: string) =>
      url === '/integrations/list'
        ? Promise.resolve(response(undefined, false))
        : Promise.resolve(response({})),
    );

    const instructions = await screen.findByPlaceholderText(/Keep a friendly and professional tone/);
    fireEvent.change(instructions, { target: { value: 'A calmer voice while channels are down' } });
    expect(instructions).toHaveProperty('value', 'A calmer voice while channels are down');

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/brands/brand-1',
        expect.objectContaining({ method: 'PUT' }),
      ),
    );

    const body = savedBody();
    expect(body.instructions).toBe('A calmer voice while channels are down');
    expect(body.languageProfiles.en.instructions).toBe(
      'A calmer voice while channels are down',
    );
    expect(screen.getByText('Failed to load channels')).toBeTruthy();
  });

  it('keeps the channel picker for a genuine empty response', async () => {
    renderVoiceWithFetch((url: string) =>
      url === '/integrations/list'
        ? Promise.resolve(response({ integrations: [] }))
        : Promise.resolve(response({})),
    );

    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: 'Select Channel' }),
      ).toBeTruthy(),
    );
    expect(screen.queryByText('Failed to load channels')).toBeNull();
  });

  it('lists the channels on success', async () => {
    renderVoiceWithFetch((url: string) =>
      url === '/integrations/list'
        ? Promise.resolve(response({ integrations: channels }))
        : Promise.resolve(response({})),
    );

    const picker = await screen.findByRole('combobox', {
      name: 'Select Channel',
    });
    fireEvent.focus(picker);
    fireEvent.click(picker);
    fireEvent.change(picker, { target: { value: 'LinkedIn' } });

    expect(
      await screen.findByRole('option', {
        hidden: true,
        name: 'LinkedIn · Postmill AI',
      }),
    ).toBeTruthy();
    expect(screen.queryByText('Failed to load channels')).toBeNull();
  });
});
