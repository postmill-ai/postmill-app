import 'reflect-metadata';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { RenderVideoDesignDto } from './render-video.design.dto';

const dtoWithPosterTime = (posterTimeMs: number) => {
  const dto = new RenderVideoDesignDto();
  dto.composition = {};
  dto.posterTimeMs = posterTimeMs;
  return dto;
};

describe('RenderVideoDesignDto sourceDesignName', () => {
  it('accepts a source design name up to 200 characters', async () => {
    const dto = dtoWithPosterTime(0);
    dto.sourceDesignName = 'D'.repeat(200);
    expect(await validate(dto)).toHaveLength(0);
  });

  it('rejects a source design name over 200 characters', async () => {
    const dto = dtoWithPosterTime(0);
    dto.sourceDesignName = 'D'.repeat(201);
    const errors = await validate(dto);
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('sourceDesignName');
  });
});

describe('RenderVideoDesignDto posterTimeMs', () => {
  it.each([0, 1250, 180000])('accepts an integer timestamp within the render cap: %s', async (value) => {
    expect(await validate(dtoWithPosterTime(value))).toHaveLength(0);
  });

  it.each([-1, 1.5, 180001])('rejects an invalid timestamp: %s', async (value) => {
    const errors = await validate(dtoWithPosterTime(value));
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('posterTimeMs');
  });
});
