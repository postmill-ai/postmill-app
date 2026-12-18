import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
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
    const expiresAtDate = this.parseFutureExpiresAt(expiresAt);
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
    const revoked = await this.repo.revoke(id, userId, orgId);
    if (revoked.count === 1) {
      return revoked;
    }
    // The conditional update matched no active row. Retrying revocation of an
    // owned key that is already revoked must still succeed because the desired
    // state holds; only a missing or foreign key is a 404.
    const owned = await this.repo.findOwned(id, userId, orgId);
    if (!owned) {
      throw new NotFoundException('API key not found');
    }
    return revoked;
  }

  /**
   * Revoke a key and issue its replacement.
   *
   * An omitted expiry preserves the expiry of the key being rotated. A
   * time-bounded credential must never silently become a non-expiring one, so
   * callers have to pass an explicit `expiresAt` to change the boundary. An
   * expired key must be given a future expiry: reusing its past one would
   * produce a replacement that never authenticates.
   *
   * A key can only be rotated while it is active. If the conditional revoke in
   * the transaction matched no row — because the key was already revoked, or a
   * concurrent rotation revoked it first — no replacement is created and the
   * caller gets a 404.
   */
  async rotateKey(id: string, userId: string, orgId: string, name: string, expiresAt?: string) {
    const current = await this.repo.findOwnedExpiry(id, userId, orgId);
    const replacementExpiry = expiresAt ? new Date(expiresAt) : current?.expiresAt ?? null;
    // Only validate the expiry when the key is actually active. A missing row
    // (revoked, foreign, or nonexistent) falls through to the conditional
    // revoke, which answers 404 without minting a replacement.
    if (
      current &&
      replacementExpiry &&
      (Number.isNaN(replacementExpiry.getTime()) ||
        replacementExpiry.getTime() <= Date.now())
    ) {
      throw new BadRequestException('Choose a future expiry for the replacement key');
    }
    const { plaintext, hashedKey, prefix } = this.generateKey();
    const rotated = await this.repo.rotate(id, userId, orgId, {
      name,
      hashedKey,
      prefix,
      expiresAt: replacementExpiry,
    });
    if (!rotated) {
      throw new NotFoundException('API key not found or already revoked');
    }
    return { plaintext, prefix, name };
  }

  async touchLastUsed(id: string, orgId: string) {
    return this.repo.touchLastUsed(id, orgId);
  }
}
