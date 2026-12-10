import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { getValidSession } from '@postmill-ai/nestjs-libraries/auth/session-binding';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { UsersService } from '@postmill-ai/nestjs-libraries/database/prisma/users/users.service';

export async function authenticateCollaborationToken(
  token: string,
  usersService: UsersService,
  organizationService: OrganizationService
): Promise<{ userId: string; orgId: string } | null> {
  try {
    const payload = AuthService.verifyJWT(token) as {
      id: string;
      exp?: number;
      sid?: string;
    } | null;
    if (!payload?.id || typeof payload.exp !== 'number') return null;

    if (
      payload.sid &&
      !(await getValidSession(usersService, payload.id, payload.sid))
    ) {
      return null;
    }

    const user = await usersService.getUserById(payload.id);
    if (!user) return null;
    const orgs = await organizationService.getOrgsByUserId(user.id);
    if (!orgs?.length) return null;
    return { userId: user.id, orgId: orgs[0].id };
  } catch {
    return null;
  }
}
