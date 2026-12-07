import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { UpdateDesignDto } from './update-design.dto';
import { RenderVideoDesignDto } from './render-video.design.dto';

describe('Designer naming and folder DTOs', () => {
  it.each([null, 'folder-1'])('accepts folderId %s on a design update', async (folderId) => {
    const dto = plainToInstance(UpdateDesignDto, { folderId });
    expect(await validate(dto)).toEqual([]);
  });

  it('accepts a design name for video artifact naming', async () => {
    const dto = plainToInstance(RenderVideoDesignDto, {
      composition: {}, designName: 'Instagram Post · Nov 18',
    });
    expect(await validate(dto)).toEqual([]);
  });
});
