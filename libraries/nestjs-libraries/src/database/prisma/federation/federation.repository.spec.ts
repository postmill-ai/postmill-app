import { describe, it, expect, vi } from 'vitest';
import { FederationRepository } from './federation.repository';

/**
 * KAN-1057 — markCodeExchanged must be a conditional claim keyed on the code
 * hash. The previous plain `update({ where: { id } })` let two requests that
 * had already read the grant both overwrite the access token.
 */
describe('FederationRepository.markCodeExchanged', () => {
  const makeRepo = (count = 1) => {
    const updateMany = vi.fn().mockResolvedValue({ count });
    const identity = { model: { instanceIdentity: {} } } as any;
    const grant = {
      model: { federationGrant: { updateMany } },
    } as any;
    return { repo: new FederationRepository(identity, grant), updateMany };
  };

  it('claims the grant by id + presented hash + non-revoked row and clears the code', async () => {
    const { repo, updateMany } = makeRepo();
    const tokenExpiresAt = new Date();

    const result = await repo.markCodeExchanged('grant-1', 'sha256:code', {
      accessToken: 'sha256:token',
      tokenExpiresAt,
    });

    expect(result).toEqual({ count: 1 });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: 'grant-1',
        authorizationCode: 'sha256:code',
        revokedAt: null,
      },
      data: {
        authorizationCode: null,
        codeExpiresAt: null,
        accessToken: 'sha256:token',
        tokenExpiresAt,
      },
    });
  });

  it('returns count 0 when the code was already consumed', async () => {
    const { repo } = makeRepo(0);
    await expect(
      repo.markCodeExchanged('grant-1', 'sha256:stale-code', {
        accessToken: 'sha256:token',
        tokenExpiresAt: new Date(),
      })
    ).resolves.toEqual({ count: 0 });
  });
});
