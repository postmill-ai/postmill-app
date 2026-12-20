import { describe, expect, it, vi } from 'vitest';
import { UsersController } from './users.controller';

describe('UsersController preferred language', () => {
  it('updates only the authenticated user', async () => {
    const users = { changePreferredLanguage: vi.fn().mockResolvedValue(undefined) };
    const controller = new UsersController(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      users as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      controller.changePreferredLanguage(
        { id: 'user-1' } as any,
        { preferredLanguage: 'de' }
      )
    ).resolves.toEqual({ success: true, preferredLanguage: 'de' });
    expect(users.changePreferredLanguage).toHaveBeenCalledWith('user-1', 'de');
  });

  it('passes the active organization when updating a personal picture', async () => {
    const users = { changePersonal: vi.fn().mockResolvedValue(undefined) };
    const controller = new UsersController(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      users as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    const body = { picture: { id: 'file-1' } };

    await controller.changePersonal(
      { id: 'user-1' } as any,
      { id: 'org-1' } as any,
      body as any,
    );

    expect(users.changePersonal).toHaveBeenCalledWith('user-1', 'org-1', body);
  });
});
