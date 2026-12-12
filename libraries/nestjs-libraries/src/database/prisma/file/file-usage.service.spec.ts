import { describe, expect, it, vi } from 'vitest';
import { FileService } from './file.service';
import { FileUsageRepository } from './file-usage.repository';

const makeService = (result: string) => {
  const usage = { record: vi.fn().mockResolvedValue(result) };
  return {
    usage,
    service: new FileService({} as never, {} as never, usage as unknown as FileUsageRepository),
  };
};

describe('FileService usage recording', () => {
  it.each([
    ['recorded', true],
    ['replayed', false],
  ])('maps %s to a successful response', async (result, recorded) => {
    const { service, usage } = makeService(result);
    await expect(service.recordUsage('org-1', 'file-1', 'insert', 'action-1')).resolves.toEqual({
      success: true,
      recorded,
    });
    expect(usage.record).toHaveBeenCalledWith('org-1', 'file-1', 'insert', 'action-1');
  });

  it('maps missing files to 404', async () => {
    const { service } = makeService('missing');
    await expect(service.recordUsage('org-1', 'foreign', 'insert', 'action-1')).rejects.toMatchObject({
      status: 404,
    });
  });

  it('maps conflicting action ids to 409', async () => {
    const { service } = makeService('conflict');
    await expect(service.recordUsage('org-1', 'file-2', 'replace', 'action-1')).rejects.toMatchObject({
      status: 409,
    });
  });
});
