import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'user-2' }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) =>
    key === 'team_member_fallback' ? 'Membre de l’équipe' : fallback,
}));

import { MemberProfile } from './member-profile';

const member = {
  id: 'user-2',
  name: null as null,
  bio: null as null,
  avatarUrl: null as null,
  role: 'Member',
  joinedAt: '2026-01-01T00:00:00.000Z',
  campaignsCreated: 3,
};

const renderProfile = (overrides: Record<string, unknown> = {}) => {
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({ ...member, ...overrides }),
  });

  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <MemberProfile />
    </SWRConfig>
  );
};

beforeEach(() => {
  fetchMock.mockReset();
});

describe('MemberProfile', () => {
  it('renders the translated fallback in the heading and initials when name is null', async () => {
    renderProfile();

    expect(await screen.findByRole('heading', { name: 'Membre de l’équipe' })).toBeTruthy();
    // First and last initial of the translated fallback.
    expect(screen.getByRole('img', { name: 'Membre de l’équipe' }).textContent).toBe('ML');
  });

  it('uses the translated fallback for the avatar alt text', async () => {
    renderProfile({ avatarUrl: '/avatar.png' });

    expect(
      (await screen.findByRole('img', { name: 'Membre de l’équipe' })).getAttribute('src')
    ).toBe('/avatar.png');
  });

  it('keeps a real member name instead of the fallback', async () => {
    renderProfile({ name: 'Ada Lovelace' });

    expect(await screen.findByRole('heading', { name: 'Ada Lovelace' })).toBeTruthy();
    expect(screen.queryByText('Membre de l’équipe')).toBeNull();
  });
});
