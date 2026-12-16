import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import { StockSearchTool } from '../stock.search.tool';
import { executeTool, makeOrganization, makeUser } from './tool-test.harness';

describe('StockSearchTool content-pack results', () => {
  const org = makeOrganization();
  const user = makeUser();

  const makeTool = () => {
    const stockMediaService = {
      searchPhotos: vi.fn().mockResolvedValue({
        results: [
          {
            id: 'vect-1',
            url: 'https://preview.vecteezy.example/photo.jpg',
            thumbUrl: 'https://preview.vecteezy.example/thumb.jpg',
            source: 'vecteezy',
            attribution: { author: 'Ada' },
          },
          {
            id: 'unsplash-1',
            url: 'https://images.unsplash.example/photo.jpg',
            thumbUrl: 'https://images.unsplash.example/thumb.jpg',
            source: 'unsplash',
          },
        ],
      }),
      searchVideos: vi.fn().mockResolvedValue({ results: [] }),
      isContentPackSource: vi.fn((source?: string) => source === 'vecteezy'),
    };
    return { tool: new StockSearchTool(stockMediaService as any), stockMediaService };
  };

  it('never offers a content-pack preview URL as attachable', async () => {
    const { tool } = makeTool();

    const result = await executeTool(tool, {
      inputData: { query: 'team meeting', kind: 'photos' },
      organization: org,
      user,
      access: { mode: 'user' },
    });

    const contentPack = result.output.find(
      (item: any) => item.source === 'vecteezy'
    );
    expect(contentPack).toMatchObject({
      id: 'vect-1',
      contentPack: true,
      source: 'vecteezy',
    });
    expect(contentPack.url).toBeUndefined();
  });

  it('keeps the direct URL for free-provider results', async () => {
    const { tool } = makeTool();

    const result = await executeTool(tool, {
      inputData: { query: 'team meeting', kind: 'photos' },
      organization: org,
      user,
      access: { mode: 'user' },
    });

    const free = result.output.find((item: any) => item.source === 'unsplash');
    expect(free).toMatchObject({
      url: 'https://images.unsplash.example/photo.jpg',
      source: 'unsplash',
    });
    expect(free.contentPack).toBeUndefined();
  });
});
