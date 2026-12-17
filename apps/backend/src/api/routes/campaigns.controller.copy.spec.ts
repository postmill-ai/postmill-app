import { describe, expect, it, vi } from 'vitest';
import { CampaignsController } from './campaigns.controller';

describe('CampaignsController copy — KAN-2004', () => {
  const org = { id: 'org-1' } as any;
  const user = { id: 'u-1' } as any;
  const body = { name: 'Launch (Copy)', shiftDates: true };

  const make = () => {
    const campaignsService = { copy: vi.fn().mockResolvedValue({ id: 'copy-1' }) };
    const ctrl = new (CampaignsController as any)(
      campaignsService,
      {},
      {},
      {},
      {},
    );
    return { ctrl, campaignsService };
  };

  it('forwards the idempotency key to the copy service', async () => {
    const { ctrl, campaignsService } = make();

    await expect(ctrl.copy(org, user, 'c-1', body, 'key-1')).resolves.toEqual({
      id: 'copy-1',
    });
    expect(campaignsService.copy).toHaveBeenCalledWith(
      'c-1',
      'org-1',
      'u-1',
      body,
      'key-1',
    );
  });

  it('keeps the key optional for older clients', async () => {
    const { ctrl, campaignsService } = make();

    await ctrl.copy(org, user, 'c-1', body);

    expect(campaignsService.copy).toHaveBeenCalledWith(
      'c-1',
      'org-1',
      'u-1',
      body,
      undefined,
    );
  });
});
