import { Injectable, HttpException } from '@nestjs/common';
import { UsersRepository } from '@postmill-ai/nestjs-libraries/database/prisma/users/users.repository';
import { Provider } from '@prisma/client';
import { UserDetailDto } from '@postmill-ai/nestjs-libraries/dtos/users/user.details.dto';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';

@Injectable()
export class UsersService {
  constructor(
    private _usersRepository: UsersRepository,
    private _organizationService: OrganizationService,
    private _fileService: FileService
  ) {}

  getUserByEmail(email: string) {
    return this._usersRepository.getUserByEmail(email);
  }

  getUserById(id: string) {
    return this._usersRepository.getUserById(id);
  }

  getActiveOwnerMemberships() {
    return this._usersRepository.getActiveOwnerMemberships();
  }

  getNamesByIds(ids: string[]) {
    return this._usersRepository.getNamesByIds(ids);
  }

  getPublicProfilesByIds(ids: string[], includeEmail = false) {
    return this._usersRepository.getPublicProfilesByIds(ids, includeEmail);
  }

  // layering: route through OrganizationService because there is no DI cycle
  // (OrganizationService does not depend on UsersService), keeping the repository
  // boundary inside the organizations domain.
  getImpersonateUser(name: string) {
    return this._organizationService.getImpersonateUser(name);
  }

  getUserByProvider(providerId: string, provider: Provider) {
    return this._usersRepository.getUserByProvider(providerId, provider);
  }

  activateUserWithPassword(id: string, password: string) {
    return this._usersRepository.activateUserWithPassword(id, password);
  }

  activateUser(id: string) {
    return this._usersRepository.activateUser(id);
  }

  verifyUserEmail(id: string) {
    return this._usersRepository.verifyUserEmail(id);
  }

  updatePassword(id: string, password: string) {
    return this._usersRepository.updatePassword(id, password);
  }

  resetPasswordWithToken(
    id: string,
    currentPasswordHash: string,
    password: string
  ) {
    return this._usersRepository.resetPasswordWithToken(
      id,
      currentPasswordHash,
      password
    );
  }

  getPersonal(userId: string) {
    return this._usersRepository.getPersonal(userId);
  }

  async changePersonal(userId: string, orgId: string, body: UserDetailDto) {
    if (body.picture) {
      const current = await this._usersRepository.getPersonal(userId);
      if (current?.picture?.id !== body.picture.id) {
        await this._fileService.assertFileAvailable(orgId, body.picture.id);
      }
    }
    return this._usersRepository.changePersonal(userId, body);
  }

  changePreferredLanguage(userId: string, preferredLanguage: string) {
    return this._usersRepository.changePreferredLanguage(userId, preferredLanguage);
  }

  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    currentSessionId?: string
  ) {
    const user = await this._usersRepository.getUserById(userId);

    if (!user?.password) {
      throw new HttpException('Password not set for this account', 400);
    }

    if (!AuthService.comparePassword(currentPassword, user.password)) {
      throw new HttpException('Current password is incorrect', 400);
    }

    const updatedUser = await this._usersRepository.updatePassword(
      userId,
      newPassword
    );
    await (currentSessionId
      ? this._usersRepository.revokeAllSessionsExcept(userId, currentSessionId)
      : this._usersRepository.revokeAllUserSessions(userId));
    return updatedUser;
  }

  // ── Sessions ──
  createSession(data: { userId: string; tokenHash: string; expiresAt: Date; ip: string; userAgent: string }) {
    return this._usersRepository.createSession(data);
  }

  getUserSessions(userId: string) {
    return this._usersRepository.getUserSessions(userId);
  }

  getSessionById(id: string) {
    return this._usersRepository.getSessionById(id);
  }

  extendSession(userId: string, id: string, expiresAt: Date) {
    return this._usersRepository.extendSession(id, userId, expiresAt);
  }

  findSessionByTokenHash(tokenHash: string) {
    return this._usersRepository.findSessionByTokenHash(tokenHash);
  }

  findSessionByPreviousTokenHash(previousTokenHash: string) {
    return this._usersRepository.findSessionByPreviousTokenHash(previousTokenHash);
  }

  revokeSession(userId: string, id: string) {
    return this._usersRepository.revokeSession(id, userId);
  }

  revokeAllSessionsExcept(userId: string, currentSessionId: string) {
    return this._usersRepository.revokeAllSessionsExcept(userId, currentSessionId);
  }

  revokeAllUserSessions(userId: string) {
    return this._usersRepository.revokeAllUserSessions(userId);
  }

  rotateSessionToken(
    userId: string,
    id: string,
    newTokenHash: string,
    previousTokenHash: string,
    ip: string,
    userAgent: string
  ) {
    return this._usersRepository.rotateSessionToken(
      id,
      userId,
      newTokenHash,
      previousTokenHash,
      ip,
      userAgent
    );
  }

  cleanupExpiredSessions() {
    return this._usersRepository.cleanupExpiredSessions();
  }

  // ── Profile ──
  updateUserAvatar(userId: string, avatarUrl: string) {
    return this._usersRepository.updateUserAvatar(userId, avatarUrl);
  }

  getProfileByUserId(userId: string) {
    return this._usersRepository.getProfileByUserId(userId);
  }
}
