import { Injectable } from '@nestjs/common';
import { AuthProviderAbstract } from '@postmill-ai/backend/services/auth/providers.interface';
import { AuthProviderManager } from '@postmill-ai/backend/services/auth/providers/auth-provider.manager';

/**
 * Backwards-compatible adapter that resolves auth provider instances through
 * AuthProviderManager. This layer no longer injects AuthProviderRepository
 * directly; the repository lives in AuthProviderManager and is forwarded to
 * kernel adapters from there.
 */
@Injectable()
export class ProvidersManager {
  constructor(private _authProviderManager: AuthProviderManager) {}

  getProvider(provider: string, version?: string): AuthProviderAbstract {
    return this._authProviderManager.getProvider(provider, version);
  }

  /**
   * Admission check for request paths that authenticate a caller: refuse a
   * provider this deployment cannot verify with before any adapter/user lookup.
   */
  isConfigured(provider: string): Promise<boolean> {
    return this._authProviderManager.isConfigured(provider);
  }
}
