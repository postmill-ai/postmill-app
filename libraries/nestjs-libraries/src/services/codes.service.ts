import { BadRequestException, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';

/** Upper bound for one mint call. Keeps an operator typo from generating a huge batch. */
export const MAX_LIFETIME_CODES_PER_REQUEST = 10_000;

@Injectable()
export class CodesService {
  /**
   * Generate a batch from an already-encrypted seed. Kept for the documented
   * out-of-band flow; the admin API uses `mintLifetimeCodes()` instead so an
   * operator never has to encrypt a seed by hand.
   */
  generateCodes(providerToken: string, count = MAX_LIFETIME_CODES_PER_REQUEST) {
    this._assertCount(count);
    try {
      return this._generateFromEncryptedSeed(providerToken, count).join('\n');
    } catch (error) {
      return '';
    }
  }

  /**
   * Mint lifetime codes without exposing the deployment encryption key or
   * requiring the caller to pre-encrypt a seed. The seed exists only in memory;
   * each returned code is a `v2:` AES-GCM envelope that `lifetimeDeal()` can
   * decrypt, and its plaintext (`<seed>:<index>`) is what `UsedCodes` records
   * after redemption.
   */
  mintLifetimeCodes(count = 1): string[] {
    this._assertCount(count);
    const seed = randomBytes(32).toString('hex');
    return this._generateFromEncryptedSeed(
      AuthService.fixedEncryption(seed),
      count
    );
  }

  private _generateFromEncryptedSeed(providerToken: string, count: number) {
    const decrypt = AuthService.fixedDecryption(providerToken);
    return Array.from({ length: count }, (_, index) =>
      AuthService.fixedEncryption(`${decrypt}:${index}`)
    );
  }

  private _assertCount(count: number) {
    if (
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_LIFETIME_CODES_PER_REQUEST
    ) {
      throw new BadRequestException(
        `count must be an integer between 1 and ${MAX_LIFETIME_CODES_PER_REQUEST}`
      );
    }
  }
}
