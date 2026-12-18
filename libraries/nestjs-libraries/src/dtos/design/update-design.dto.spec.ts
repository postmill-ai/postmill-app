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

  it.each([true, false, undefined])('accepts isUserNamed %s on a design update', async (isUserNamed) => {
    const dto = plainToInstance(UpdateDesignDto, { isUserNamed });
    expect(await validate(dto)).toEqual([]);
  });

  it('accepts an ISO updatedAt revision on a design update', async () => {
    const dto = plainToInstance(UpdateDesignDto, { updatedAt: '2026-12-10T12:00:00.000Z' });
    expect(await validate(dto)).toEqual([]);
  });

  it('rejects a malformed updatedAt revision', async () => {
    const dto = plainToInstance(UpdateDesignDto, { updatedAt: 'not-a-date' });
    expect(await validate(dto)).not.toEqual([]);
  });

  it('accepts a design name for video artifact naming', async () => {
    const dto = plainToInstance(RenderVideoDesignDto, {
      composition: {}, designName: 'Instagram Post · Nov 18',
    });
    expect(await validate(dto)).toEqual([]);
  });
});
