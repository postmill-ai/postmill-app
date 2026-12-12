import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: {
    send: vi.fn(),
    createFunction: vi.fn(),
  },
}));

import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { commsMatrixSyncOneEvent } from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import {
  createCommsMatrixSync,
  createCommsMatrixSyncOne,
} from './comms-matrix-sync';
import { captureFunctionHandler, createMockStep } from '../test/step.mock';

const makeService = () => ({
  listPollConfigs: vi.fn().mockResolvedValue([]),
  pollConfig: vi.fn().mockResolvedValue({ messages: [], nextCursor: undefined }),
  commitSyncCursor: vi.fn().mockResolvedValue({ count: 1 }),
});

describe('createCommsMatrixSync (cron, fan-out)', () => {
  let service: ReturnType<typeof makeService>;
  let getHandler: () => any;

  beforeEach(() => {
    vi.clearAllMocks();
    service = makeService();
    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createCommsMatrixSync(service as any);
  });

  it('registers a minutely UTC cron with concurrency 1', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'comms-matrix-sync',
        concurrency: 1,
        triggers: [{ cron: 'TZ=UTC * * * * *' }],
      }),
      expect.any(Function)
    );
  });

  it('fans out one sync event per enabled matrix config', async () => {
    service.listPollConfigs.mockResolvedValue([
      { id: 'cfg-1', organizationId: 'org-1' },
      { id: 'cfg-2', organizationId: 'org-2' },
    ]);
    const step = createMockStep();

    await getHandler()({ step });

    expect(step.run).toHaveBeenCalledWith('list-matrix-configs', expect.any(Function));
    expect(service.listPollConfigs).toHaveBeenCalledWith('matrix');
    expect(step.sendEvent).toHaveBeenCalledWith('fan-out-matrix-sync', [
      {
        name: 'comms/matrix.sync-one',
        data: { configId: 'cfg-1', organizationId: 'org-1' },
      },
      {
        name: 'comms/matrix.sync-one',
        data: { configId: 'cfg-2', organizationId: 'org-2' },
      },
    ]);
  });

  it('does not fan out when there are no configs', async () => {
    const step = createMockStep();

    await getHandler()({ step });

    expect(step.sendEvent).not.toHaveBeenCalled();
  });
});

describe('createCommsMatrixSyncOne (per-config poll)', () => {
  let service: ReturnType<typeof makeService>;
  let getHandler: () => any;
  const event = {
    data: { configId: 'cfg-1', organizationId: 'org-1' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    service = makeService();
    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createCommsMatrixSyncOne(service as any);
  });

  it('registers a per-config event handler with concurrency keyed by config', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'comms-matrix-sync-one',
        concurrency: { limit: 1, key: 'event.data.configId' },
        triggers: [commsMatrixSyncOneEvent],
      }),
      expect.any(Function)
    );
  });

  it('emits the batch before committing its cursor', async () => {
    service.pollConfig.mockResolvedValue({
      messages: [
        {
          externalUserId: '@alice:hs',
          externalChannelId: '!room:hs',
          text: 'hello',
          messageId: '$e1',
        },
      ],
      nextCursor: 's-2',
    });
    const step = createMockStep();

    await getHandler()({ step, event });

    expect(step.run).toHaveBeenCalledWith('poll-matrix', expect.any(Function));
    expect(service.pollConfig).toHaveBeenCalledWith('org-1', 'cfg-1', 'matrix');
    expect(step.sendEvent).toHaveBeenCalledWith('emit-inbound', [
      {
        name: 'comms/inbound.message',
        id: 'comms-inbound:cfg-1:$e1',
        data: {
          configId: 'cfg-1',
          organizationId: 'org-1',
          identifier: 'matrix',
          externalUserId: '@alice:hs',
          externalChannelId: '!room:hs',
          text: 'hello',
          messageId: '$e1',
        },
      },
    ]);
    expect(step.run).toHaveBeenCalledWith('commit-matrix-cursor', expect.any(Function));
    expect(service.commitSyncCursor).toHaveBeenCalledWith('org-1', 'cfg-1', 's-2');

    const [pollOrder, commitOrder] = step.run.mock.invocationCallOrder;
    const sendOrder = step.sendEvent.mock.invocationCallOrder[0];
    expect(pollOrder).toBeLessThan(sendOrder);
    expect(sendOrder).toBeLessThan(commitOrder);
  });

  it('does not commit the cursor when emitting the batch fails', async () => {
    service.pollConfig.mockResolvedValue({
      messages: [
        { externalUserId: '@alice:hs', text: 'hello', messageId: '$e1' },
      ],
      nextCursor: 's-2',
    });
    const step = createMockStep();
    step.sendEvent.mockRejectedValueOnce(new Error('inngest unavailable'));

    await expect(getHandler()({ step, event })).rejects.toThrow('inngest unavailable');

    expect(service.commitSyncCursor).not.toHaveBeenCalled();
  });

  it('commits a cursor that advanced without messages', async () => {
    service.pollConfig.mockResolvedValue({ messages: [], nextCursor: 's-primed' });
    const step = createMockStep();

    await getHandler()({ step, event });

    expect(step.sendEvent).not.toHaveBeenCalled();
    expect(service.commitSyncCursor).toHaveBeenCalledWith('org-1', 'cfg-1', 's-primed');
  });

  it('does not commit when the cursor did not advance', async () => {
    const step = createMockStep();

    await getHandler()({ step, event });

    expect(step.sendEvent).not.toHaveBeenCalled();
    expect(service.commitSyncCursor).not.toHaveBeenCalled();
  });
});
