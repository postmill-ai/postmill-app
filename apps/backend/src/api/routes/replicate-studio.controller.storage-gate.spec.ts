import { describe, it, expect, vi, beforeEach } from 'vitest';
import 'reflect-metadata';

import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { ReplicateStudioController } from './replicate-studio.controller';

const org = { id: 'org-1', createdAt: new Date() } as any;
const user = { id: 'user-1' } as any;

function ability(storage: boolean) {
  return {
    can: (action: AuthorizationActions, section: Sections) =>
      section === Sections.MEDIA ||
      (section === Sections.STORAGE && storage && action === AuthorizationActions.Create),
  };
}

function makeController(storage: boolean) {
  const runner = {
    runSync: vi.fn().mockResolvedValue({
      status: 'succeeded',
      kind: 'image',
      urls: ['https://cdn.replicate/out.png'],
    }),
  };
  const permissions = {
    check: vi.fn().mockResolvedValue(ability(storage)),
  };
  const controller = new ReplicateStudioController(
    runner as any,
    {} as any,
    {} as any,
    {} as any,
    permissions as any,
    {} as any
  );
  return { controller, runner, permissions };
}

// Every run that persists an artifact must be storage-gated before the paid
// provider call, but the sync STT branch returns transcript text only (no File
// row, no media job), so it must still run for an org at its storage cap
// (KAN-1698).
describe('ReplicateStudioController — paid run storage gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('run/async declares the static hosted storage policy ahead of MEDIA', () => {
    const policies = Reflect.getMetadata(
      CHECK_POLICIES_KEY,
      ReplicateStudioController.prototype.runAsync
    );

    expect(policies).toEqual([
      [AuthorizationActions.Create, Sections.STORAGE],
      [AuthorizationActions.Create, Sections.MEDIA],
    ]);
  });

  it('run/sync stays MEDIA-only at route level (storage is operation-aware)', () => {
    const policies = Reflect.getMetadata(
      CHECK_POLICIES_KEY,
      ReplicateStudioController.prototype.runSync
    );

    expect(policies).toEqual([[AuthorizationActions.Create, Sections.MEDIA]]);
  });

  it('refuses a capped org image run before the provider call', async () => {
    const { controller, runner, permissions } = makeController(false);

    await expect(
      controller.runSync(
        {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'a cat' },
          operation: 'image',
        } as any,
        org,
        user
      )
    ).rejects.toBeInstanceOf(SubscriptionException);

    expect(permissions.check).toHaveBeenCalledWith(
      'org-1',
      org.createdAt,
      'USER',
      [[AuthorizationActions.Create, Sections.STORAGE]]
    );
    expect(runner.runSync).not.toHaveBeenCalled();
  });

  it('admits an image run with storage headroom', async () => {
    const { controller, runner } = makeController(true);

    const result = await controller.runSync(
      {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'a cat' },
        operation: 'image',
      } as any,
      org,
      user
    );

    expect(result).toMatchObject({ status: 'succeeded', kind: 'image' });
    expect(runner.runSync).toHaveBeenCalledWith('org-1', 'user-1', {
      modelId: 'black-forest-labs/flux-dev',
      input: { prompt: 'a cat' },
      operation: 'image',
    });
  });

  it('does not gate the sync STT branch on storage', async () => {
    const { controller, runner, permissions } = makeController(false);
    runner.runSync.mockResolvedValue({
      status: 'succeeded',
      kind: 'text',
      text: 'hello world',
    });

    const result = await controller.runSync(
      {
        modelId: 'openai/whisper',
        input: { audio: 'https://example.com/a.mp3' },
        operation: 'stt',
      } as any,
      org,
      user
    );

    expect(result).toEqual({ status: 'succeeded', kind: 'text', text: 'hello world' });
    expect(permissions.check).not.toHaveBeenCalled();
    expect(runner.runSync).toHaveBeenCalledWith('org-1', 'user-1', {
      modelId: 'openai/whisper',
      input: { audio: 'https://example.com/a.mp3' },
      operation: 'stt',
    });
  });
});
