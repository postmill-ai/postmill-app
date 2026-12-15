import { BadRequestException, Injectable } from '@nestjs/common';
import { ApiKeysRepository } from '@postmill-ai/nestjs-libraries/database/prisma/api-keys/api-keys.repository';
import * as crypto from 'crypto';

@Injectable()
export class ApiKeysService {
  constructor(private repo: ApiKeysRepository) {}

  private generateKey(): { plaintext: string; hashedKey: string; prefix: string } {
    const random = crypto.randomBytes(32).toString('base64').replace(/[+/=]/g, '').slice(0, 43);
    const plaintext = `pm_live_${random}`;
    const hashedKey = crypto.createHash('sha256').update(plaintext).digest('hex');
    const prefix = `pm_live_${plaintext.slice(8, 12)}`;
    return { plaintext, hashedKey, prefix };
  }

  private parseFutureExpiresAt(expiresAt?: string): Date | null {
    if (!expiresAt) return null;
    const expiresAtDate = new Date(expiresAt);
    if (
      Number.isNaN(expiresAtDate.getTime()) ||
      expiresAtDate.getTime() <= Date.now()
    ) {
      throw new BadRequestException('Choose a future expiry for the API key');
    }
    return expiresAtDate;
  }

  async createKey(userId: string, orgId: string, name: string, expiresAt?: string) {
    return this.createKeyWithExpiresAt(
      userId,
      orgId,
      name,
      this.parseFutureExpiresAt(expiresAt),
    );
  }

  private async createKeyWithExpiresAt(
    userId: string,
    orgId: string,
    name: string,
    expiresAtDate: Date | null,
  ) {
    const { plaintext, hashedKey, prefix } = this.generateKey();
    await this.repo.create({ organizationId: orgId, userId, name, hashedKey, prefix, expiresAt: expiresAtDate });
    return { plaintext, prefix, name };
  }

  async listKeys(userId: string, orgId: string) {
    return this.repo.listForUserOrg(userId, orgId);
  }

  async findActiveByHash(hash: string) {
    return this.repo.findActiveByHash(hash);
  }

  async revokeKey(id: string, userId: string, orgId: string) {
    return this.repo.revoke(id, userId, orgId);
  }

  async rotateKey(id: string, userId: string, orgId: string, name: string, expiresAt?: string) {
    const expiresAtDate = this.parseFutureExpiresAt(expiresAt);
    await this.repo.revoke(id, userId, orgId);
    return this.createKeyWithExpiresAt(userId, orgId, name, expiresAtDate);
  }

  async touchLastUsed(id: string, orgId: string) {
    return this.repo.touchLastUsed(id, orgId);
  }
}
