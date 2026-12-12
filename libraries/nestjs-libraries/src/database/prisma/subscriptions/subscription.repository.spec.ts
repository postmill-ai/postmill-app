import { describe, it, expect, vi } from 'vitest';
import { SubscriptionRepository } from './subscription.repository';

/**
 * KAN-1354: a manual/lifetime grant is a fresh entitlement. The shared upsert
 * must clear a stale dunning marker left by an earlier vendor row, or the org
 * stays on STARTER limits (and, after KAN-1046, loses public API access)
 * despite the grant. Vendor events keep their own grace handling in
 * PaymentsService.applyEvent, which deliberately preserves the marker on unpaid
 * states, so the clear is scoped to manual grants.
 */
describe('SubscriptionRepository.createOrUpdateSubscription grace marker', () => {
  const makeRepo = () => {
    const upsert = vi.fn().mockResolvedValue({});
    const update = vi.fn().mockResolvedValue({});
    const tx = { subscription: { upsert }, organization: { update } };
    const repo = new SubscriptionRepository(
      { model: { subscription: { upsert } } } as any,
      { model: { organization: { update } } } as any,
      {} as any,
      {} as any,
      {} as any,
      { $transaction: vi.fn(async (cb: any) => cb(tx)) } as any
    );
    return { repo, upsert };
  };

  const grant = (repo: SubscriptionRepository, provider: string) =>
    repo.createOrUpdateSubscription(
      false,
      'identifier',
      'customer-1',
      5,
      'TEAM',
      'MONTHLY',
      null,
      undefined,
      { id: 'org-1' },
      provider
    );

  it('clears a stale gracePeriodEnd on a manual grant', async () => {
    const { repo, upsert } = makeRepo();

    await grant(repo, 'manual');

    expect(upsert.mock.calls[0][0].update.gracePeriodEnd).toBeNull();
  });

  it('leaves vendor-event grace handling to PaymentsService.applyEvent', async () => {
    const { repo, upsert } = makeRepo();

    await grant(repo, 'stripe');

    expect(upsert.mock.calls[0][0].update).not.toHaveProperty('gracePeriodEnd');
  });
});
