import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'reflect-metadata';

const mockLeaveOrganization = vi.fn();

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({
    OrganizationService: class {
      leaveOrganization = mockLeaveOrganization;
    },
  })
);

import { LeaveOrganizationController } from './leave-organization.controller';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';

const org = { id: 'org-1' } as any;
const user = { id: 'user-1', isSuperAdmin: false } as any;

const response = () => ({ cookie: vi.fn(), header: vi.fn() }) as any;

describe('LeaveOrganizationController', () => {
  let controller: LeaveOrganizationController;
  const previousEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.FRONTEND_URL = 'https://app.example.com';
    delete process.env.NOT_SECURED;
    controller = new LeaveOrganizationController(
      new (OrganizationService as any)()
    );
  });

  afterEach(() => {
    process.env = { ...previousEnv };
  });

  it('is self-service: the route carries no members:manage requirement', () => {
    expect(
      Reflect.getMetadata(
        REQUIRE_PERMISSION_KEY,
        LeaveOrganizationController.prototype.leaveOrganization
      )
    ).toBeUndefined();
  });

  it('delegates to the service with the request org and acting user', async () => {
    mockLeaveOrganization.mockResolvedValue({ nextOrgId: 'org-2' });
    const res = response();

    await controller.leaveOrganization(org, user, res);

    expect(mockLeaveOrganization).toHaveBeenCalledWith(org, user);
  });

  it('switches showorg to the next active organization after leaving', async () => {
    mockLeaveOrganization.mockResolvedValue({ nextOrgId: 'org-2' });
    const res = response();

    const result = await controller.leaveOrganization(org, user, res);

    expect(result).toEqual({ nextOrgId: 'org-2' });
    expect(res.cookie).toHaveBeenCalledWith(
      'showorg',
      'org-2',
      expect.objectContaining({
        domain: '.example.com',
        secure: true,
        httpOnly: true,
        sameSite: 'none',
      })
    );
  });

  it('clears showorg when the user has no remaining organization', async () => {
    mockLeaveOrganization.mockResolvedValue({ nextOrgId: null });
    const res = response();

    await controller.leaveOrganization(org, user, res);

    expect(res.cookie).toHaveBeenCalledWith(
      'showorg',
      '',
      expect.objectContaining({ maxAge: -1 })
    );
  });

  it.each(['false', '0'])(
    'keeps hardened cookie options and omits showorg header in development when NOT_SECURED=%s',
    async (value) => {
      process.env.NODE_ENV = 'development';
      process.env.NOT_SECURED = value;
      mockLeaveOrganization.mockResolvedValue({ nextOrgId: 'org-2' });
      const res = response();

      await controller.leaveOrganization(org, user, res);

      expect(res.cookie).toHaveBeenCalledWith(
        'showorg',
        'org-2',
        expect.objectContaining({
          domain: '.example.com',
          secure: true,
          httpOnly: true,
          sameSite: 'none',
        })
      );
      expect(res.header).not.toHaveBeenCalled();
    }
  );
});
