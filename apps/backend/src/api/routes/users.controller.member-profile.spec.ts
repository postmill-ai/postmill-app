import { describe, expect, it, vi } from 'vitest';
import { UsersController } from './users.controller';

const makeController = (member: unknown) => {
  const organizations = { getMemberProfile: vi.fn().mockResolvedValue(member) };
  const campaigns = { countCreatedBy: vi.fn().mockResolvedValue(3) };
  const controller = new UsersController(
    {} as never,
    {} as never,
    {} as never,
    organizations as never,
    {} as never,
    campaigns as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { controller, organizations, campaigns };
};

const member = (profile: unknown) => ({
  createdAt: new Date('2026-01-01'),
  roleRef: { key: 'member', name: 'Member' },
  user: {
    id: 'user-2',
    email: 'private@example.com',
    profile,
  },
});

describe('UsersController.memberProfile', () => {
  it('uses a non-PII fallback when a teammate has no name', async () => {
    const { controller } = makeController(member({ name: null, lastName: null }));

    const result = await controller.memberProfile({ id: 'org-1' } as never, 'user-2');

    expect(result.name).toBe('Team member');
    expect(JSON.stringify(result)).not.toContain('private@example.com');
    expect(result.campaignsCreated).toBe(3);
  });

  it('retains the teammate full name when present', async () => {
    const { controller } = makeController(member({ name: 'Ada', lastName: 'Lovelace' }));

    const result = await controller.memberProfile({ id: 'org-1' } as never, 'user-2');

    expect(result.name).toBe('Ada Lovelace');
  });
});
