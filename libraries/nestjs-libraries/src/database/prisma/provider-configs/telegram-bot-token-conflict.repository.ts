import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';

// Telegram allows a bot to either receive chat updates (comms webhook) or post
// to a channel (`getUpdates`), never both. A bot token used for one purpose by
// any org must therefore be refused for the other purpose in every org.
//
// This repository deliberately reads across organizations. The check is the
// only reason: it returns a boolean and never exposes an org id, config id, or
// token ciphertext to its caller. Decryption happens in memory after the rows
// are read — the ciphertext carries a random IV, so comparing it in SQL is
// impossible (and filtering on it would silently miss every conflicting row).
@Injectable()
export class TelegramBotTokenConflictRepository {
  private readonly _logger = new Logger(TelegramBotTokenConflictRepository.name);

  constructor(
    private _prisma: PrismaService,
    private _encryption: EncryptionService,
  ) {}

  // Reads channel (`orgProviderConfiguration`) rows only: true when the token
  // is already a posting-channel bot for any org.
  // cross-org by design (KAN-911): token-conflict check only; returns no org
  // data to the caller.
  async isTokenUsedByAnyTelegramChannel(token: string): Promise<boolean> {
    const normalized = this.#normalize(token);
    if (!normalized) return false;
    const rows = await this._prisma.orgProviderConfiguration.findMany({
      where: { identifier: 'telegram' },
      select: { clientId: true },
    });
    return rows.some(
      (row) => this.#decryptChannelBotToken(row.clientId) === normalized,
    );
  }

  // Reads comms (`commsProviderConfig`) rows only: true when the token is
  // already a chat bot for any org.
  // cross-org by design (KAN-911): token-conflict check only; returns no org
  // data to the caller.
  async isTokenUsedByAnyTelegramComms(token: string): Promise<boolean> {
    const normalized = this.#normalize(token);
    if (!normalized) return false;
    const rows = await this._prisma.commsProviderConfig.findMany({
      where: { identifier: 'telegram' },
      select: { credentials: true },
    });
    return rows.some(
      (row) => this.#decryptCommsBotToken(row.credentials) === normalized,
    );
  }

  #normalize(token: string | null | undefined): string {
    return token?.trim() ?? '';
  }

  // Comms credentials are an encrypted JSON blob; the bot token is its
  // `botToken` key.
  #decryptCommsBotToken(stored: string | null): string {
    if (!stored) return '';
    try {
      const parsed = JSON.parse(this._encryption.decrypt(stored));
      return this.#normalize(parsed?.botToken);
    } catch {
      this._logger.warn('Could not decrypt a Telegram comms bot token for the conflict check');
      return '';
    }
  }

  // Channel configs encrypt the bot token directly in `clientId`.
  #decryptChannelBotToken(stored: string | null): string {
    if (!stored) return '';
    try {
      return this.#normalize(this._encryption.decrypt(stored));
    } catch {
      this._logger.warn('Could not decrypt a Telegram channel bot token for the conflict check');
      return '';
    }
  }
}
