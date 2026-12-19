import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockResolveIcon = vi.fn();
vi.mock('../../../media/designer-doc/icon-resolver', () => ({
  resolveIconifyIcon: (name: string) => mockResolveIcon(name),
}));

import { AiDesignerComposerService } from './ai-designer-composer.service';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import type { AssetResult, DesignPlan } from '../../ai-designer.types';

const makePlan = (overrides: Partial<DesignPlan> = {}): DesignPlan => ({
  variantId: 'v1',
  skill: 'social',
  concept: 'Coffee launch',
  formatTemplate: 'hero-fullbleed',
  styleId: 'bold',
  palette: [],
  typeScale: {},
  background: { kind: 'solid', value: '#0A0A0A' },
  slots: [
    { id: 'img', role: 'image', kind: 'image' },
    { id: 'headline', role: 'headline', kind: 'text' },
  ],
  assetNeeds: [],
  ...overrides,
});

const squareAsset = (slotId: string, path: string): AssetResult => ({
  slotId,
  fileId: `f-${slotId}`,
  path,
  type: 'image',
  naturalWidth: 1024,
  naturalHeight: 1024,
});

const STORY = { formatId: 'ig-story', width: 1080, height: 1920, name: 'Story' };
const SQUARE = { formatId: 'ig-square', width: 1080, height: 1080, name: 'Square' };

const makeService = () => {
  const aiDefaults = {
    imageBgRemove: vi.fn(),
    imageFocalPoint: vi.fn(),
  };
  const fileService = {
    importFromUrl: vi.fn(async () => ({
      id: 'cut-file',
      path: '/uploads/cut.png',
    })),
  };
  const service = new AiDesignerComposerService(
    new DesignerDocService() as any,
    { generateText: vi.fn() } as any,
    aiDefaults as any,
    fileService as any
  );
  return { service, aiDefaults, fileService };
};

const input = (
  plan: DesignPlan,
  assets: Record<string, AssetResult>,
  outputs = [STORY]
) => ({
  plan,
  copy: { headline: 'Big launch' },
  assets,
  outputs,
  orgId: 'org-1',
  userId: 'user-1',
});

const handlerContext = (payload: unknown, metadata: Record<string, unknown> = {}) => ({
  raw_input: JSON.stringify(payload),
  metadata: { orgId: 'org-1', userId: 'user-1', ...metadata },
});

describe('AiDesignerComposerService in-process handler abort', () => {
  beforeEach(() => {
    mockResolveIcon.mockReset();
  });

  it('does no billable work when the dispatch signal is already aborted', async () => {
    const { service, aiDefaults } = makeService();
    const plan = makePlan({
      background: { kind: 'image', ref: 'asset:bg' },
      slots: [
        { id: 'img', role: 'image', kind: 'image', mask: 'subject-knockout' },
        { id: 'icon', role: 'mdi:rocket', kind: 'icon' },
        { id: 'headline', role: 'headline', kind: 'text' },
      ],
    });

    await expect(
      (service as any)._handler(
        handlerContext(
          input(plan, {
            bg: squareAsset('bg', 'https://example.com/bg.png'),
            img: squareAsset('img', 'https://example.com/img.png'),
          })
        ),
        undefined,
        AbortSignal.abort()
      )
    ).rejects.toThrow('Cancelled');

    expect(mockResolveIcon).not.toHaveBeenCalled();
    expect(aiDefaults.imageBgRemove).not.toHaveBeenCalled();
    expect(aiDefaults.imageFocalPoint).not.toHaveBeenCalled();
  });

  it('honors the legacy metadata.signal carrier', async () => {
    const { service, aiDefaults } = makeService();
    const plan = makePlan();

    await expect(
      (service as any)._handler(
        handlerContext(input(plan, { img: squareAsset('img', 'https://example.com/i.png') }), {
          signal: AbortSignal.abort(),
        })
      )
    ).rejects.toThrow('Cancelled');

    expect(aiDefaults.imageBgRemove).not.toHaveBeenCalled();
    expect(aiDefaults.imageFocalPoint).not.toHaveBeenCalled();
  });

  it('stops further icon resolution and billable work when aborted mid-flight', async () => {
    const { service, aiDefaults } = makeService();
    const controller = new AbortController();
    mockResolveIcon.mockImplementationOnce(() => new Promise(() => undefined));
    const plan = makePlan({
      background: { kind: 'image', ref: 'asset:bg' },
      slots: [
        { id: 'icon1', role: 'mdi:one', kind: 'icon' },
        { id: 'icon2', role: 'mdi:two', kind: 'icon' },
        { id: 'img', role: 'image', kind: 'image', mask: 'subject-knockout' },
        { id: 'headline', role: 'headline', kind: 'text' },
      ],
    });

    const pending = (service as any)._handler(
      handlerContext(
        input(plan, {
          bg: squareAsset('bg', 'https://example.com/bg.png'),
          img: squareAsset('img', 'https://example.com/img.png'),
        })
      ),
      undefined,
      controller.signal
    );
    await vi.waitFor(() => expect(mockResolveIcon).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(pending).rejects.toThrow('Cancelled');
    expect(mockResolveIcon).toHaveBeenCalledTimes(1);
    expect(mockResolveIcon).toHaveBeenCalledWith('mdi:one');
    expect(aiDefaults.imageBgRemove).not.toHaveBeenCalled();
    expect(aiDefaults.imageFocalPoint).not.toHaveBeenCalled();
  });

  it('stops further knockout and focal-point lookups when aborted mid-knockout', async () => {
    const { service, aiDefaults } = makeService();
    const controller = new AbortController();
    aiDefaults.imageBgRemove.mockImplementationOnce(
      () => new Promise(() => undefined)
    );
    const plan = makePlan({
      slots: [
        { id: 'img', role: 'image', kind: 'image', mask: 'subject-knockout' },
        { id: 'headline', role: 'headline', kind: 'text' },
      ],
    });

    const pending = (service as any)._handler(
      handlerContext(
        input(plan, { img: squareAsset('img', 'https://example.com/img.png') }, [
          STORY,
          SQUARE,
        ])
      ),
      undefined,
      controller.signal
    );
    await vi.waitFor(() => expect(aiDefaults.imageBgRemove).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(pending).rejects.toThrow('Cancelled');
    expect(aiDefaults.imageBgRemove).toHaveBeenCalledTimes(1);
    expect(aiDefaults.imageFocalPoint).not.toHaveBeenCalled();
  });

  it('stops further focal-point lookups when aborted mid-lookup', async () => {
    const { service, aiDefaults } = makeService();
    const controller = new AbortController();
    aiDefaults.imageFocalPoint.mockImplementationOnce(
      () => new Promise(() => undefined)
    );
    const plan = makePlan({
      background: { kind: 'image', ref: 'asset:bg' },
      slots: [
        { id: 'img', role: 'image', kind: 'image' },
        { id: 'headline', role: 'headline', kind: 'text' },
      ],
    });

    const pending = (service as any)._handler(
      handlerContext(
        input(plan, {
          bg: squareAsset('bg', 'https://example.com/bg.png'),
          img: squareAsset('img', 'https://example.com/img.png'),
        })
      ),
      undefined,
      controller.signal
    );
    await vi.waitFor(() => expect(aiDefaults.imageFocalPoint).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(pending).rejects.toThrow('Cancelled');
    expect(aiDefaults.imageFocalPoint).toHaveBeenCalledTimes(1);
    expect(aiDefaults.imageFocalPoint.mock.calls[0]).toEqual([
      'org-1',
      'https://example.com/bg.png',
    ]);
  });
});
