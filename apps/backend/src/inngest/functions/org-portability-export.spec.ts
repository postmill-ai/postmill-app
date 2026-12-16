import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { createOrgPortabilityExpiry, createOrgPortabilityExport } from './org-portability-export';
import { captureFunctionHandler, createMockStep } from '../test/step.mock';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { createFunction: vi.fn() },
}));

describe('createOrgPortabilityExport', () => {
  beforeEach(() => vi.clearAllMocks());

  it('builds one export in a durable step', async () => {
    const service = { processExport: vi.fn(async () => undefined) };
    const getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createOrgPortabilityExport(service as any);
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'org-portability-export',
        concurrency: 1,
        triggers: [{ event: 'org/portability.export' }],
      }),
      expect.any(Function),
    );
    const step = createMockStep();
    await getHandler()({ step, event: { data: { jobId: 'job-1' } } });
    expect(step.run).toHaveBeenCalledWith('export-organization', expect.any(Function));
    expect(service.processExport).toHaveBeenCalledWith('job-1');
  });
});

describe('createOrgPortabilityExpiry', () => {
  beforeEach(() => vi.clearAllMocks());

  it('re-dispatches interrupted exports before purging expired archives', async () => {
    const service = {
      recoverInterruptedExports: vi.fn(async () => 2),
      purgeExpired: vi.fn(async () => 1),
    };
    const getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createOrgPortabilityExpiry(service as any);
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'org-portability-expiry',
        triggers: [{ cron: '17 * * * *' }],
      }),
      expect.any(Function),
    );
    const step = createMockStep();
    await getHandler()({ step });
    expect(step.run).toHaveBeenCalledWith('recover-interrupted-organization-exports', expect.any(Function));
    expect(step.run).toHaveBeenCalledWith('purge-expired-organization-archives', expect.any(Function));
    expect(service.recoverInterruptedExports).toHaveBeenCalled();
    expect(service.purgeExpired).toHaveBeenCalled();
    expect(step.run.mock.invocationCallOrder[0]).toBeLessThan(step.run.mock.invocationCallOrder[1]);
  });
});
