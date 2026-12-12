import { describe, expect, it, vi } from 'vitest';
import { CampaignsController } from './campaigns.controller';

describe('CampaignsController.update', () => {
  it('preserves explicit nulls for clearable fields', async () => {
    const campaignsService = {
      update: vi.fn().mockResolvedValue({ id: 'c1', name: 'Launch' }),
    };
    const controller = new (CampaignsController as any)(campaignsService);

    await controller.update(
      { id: 'org-1' },
      'c1',
      {
        color: null,
        description: null,
        startDate: null,
        endDate: null,
        goals: null,
      },
    );

    expect(campaignsService.update).toHaveBeenCalledWith('c1', 'org-1', {
      name: undefined,
      color: null,
      description: null,
      startDate: null,
      endDate: null,
      archived: undefined,
      utmEnabled: undefined,
      client: undefined,
      project: undefined,
      tags: undefined,
      goals: null,
    });
  });
});
