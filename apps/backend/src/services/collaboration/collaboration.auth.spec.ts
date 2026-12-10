import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { authenticateCollaborationToken } from './collaboration.auth';

const makeServices = () => {
  const usersService = {
    getSessionById: vi.fn(),
    getUserById: vi.fn().mockResolvedValue({ id: 'user-1' }),
  };
  const organizationService = {
    getOrgsByUserId: vi.fn().mockResolvedValue([{ id: 'org-1' }]),
  };
  return { usersService, organizationService };
};

describe('authenticateCollaborationToken', () => {
  beforeEach(() => {
    vi.spyOn(AuthService, 'verifyJWT').mockReturnValue({
      id: 'user-1',
      sid: 'session-1',
      exp: Math.floor(Date.now() / 1000) + 3600,
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts a token bound to a live session', async () => {
    const { usersService, organizationService } = makeServices();
    usersService.getSessionById.mockResolvedValue({
      id: 'session-1',
      userId: 'user-1',
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(
      authenticateCollaborationToken(
        'bound-token',
        usersService as any,
        organizationService as any
      )
    ).resolves.toEqual({ userId: 'user-1', orgId: 'org-1' });
  });

  it('rejects a token whose session was revoked', async () => {
    const { usersService, organizationService } = makeServices();
    usersService.getSessionById.mockResolvedValue({
      id: 'session-1',
      userId: 'user-1',
      revokedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(
      authenticateCollaborationToken(
        'bound-token',
        usersService as any,
        organizationService as any
      )
    ).resolves.toBeNull();
    expect(usersService.getUserById).not.toHaveBeenCalled();
    expect(organizationService.getOrgsByUserId).not.toHaveBeenCalled();
  });

  it('keeps accepting an unexpired legacy token without a session binding', async () => {
    vi.mocked(AuthService.verifyJWT).mockReturnValue({
      id: 'user-1',
      exp: Math.floor(Date.now() / 1000) + 3600,
    } as any);
    const { usersService, organizationService } = makeServices();

    await expect(
      authenticateCollaborationToken(
        'legacy-token',
        usersService as any,
        organizationService as any
      )
    ).resolves.toEqual({ userId: 'user-1', orgId: 'org-1' });
    expect(usersService.getSessionById).not.toHaveBeenCalled();
  });
});
