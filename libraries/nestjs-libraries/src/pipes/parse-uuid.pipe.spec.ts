import { describe, it, expect, afterEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { isUuid, isUuidOrDemo, ParseUuidPipe } from './parse-uuid.pipe';

const UUID = '3f1f0f0e-0a6b-4a9c-9d3e-2b8c7d6e5f40';

describe('ParseUuidPipe / isUuid / isUuidOrDemo', () => {
  const ORIGINAL_ENV = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = ORIGINAL_ENV;
  });

  it('accepts real uuids in any environment', () => {
    process.env.NODE_ENV = 'production';
    expect(isUuid(UUID)).toBe(true);
    expect(isUuidOrDemo(UUID)).toBe(true);
  });

  it('rejects non-uuid values', () => {
    expect(isUuid('not-an-id!')).toBe(false);
    expect(isUuid('demo-ab12cd34-sc-1')).toBe(false);
    expect(isUuid('')).toBe(false);
    expect(isUuid(undefined)).toBe(false);
    expect(isUuid(123)).toBe(false);
  });

  // R2 — demo-* ids are a dev-seeder convenience; production must 400 them.
  it('accepts demo-* ids only in development', () => {
    process.env.NODE_ENV = 'development';
    expect(isUuidOrDemo('demo-ab12cd34-sc-1')).toBe(true);

    process.env.NODE_ENV = 'production';
    expect(isUuidOrDemo('demo-ab12cd34-sc-1')).toBe(false);

    process.env.NODE_ENV = 'test';
    expect(isUuidOrDemo('demo-ab12cd34-sc-1')).toBe(false);
  });

  it('transform passes valid ids through and 400s otherwise', () => {
    process.env.NODE_ENV = 'development';
    const pipe = new ParseUuidPipe();
    expect(pipe.transform('demo-ab12cd34-sc-1')).toBe('demo-ab12cd34-sc-1');

    process.env.NODE_ENV = 'production';
    expect(() => pipe.transform('demo-ab12cd34-sc-1')).toThrow(BadRequestException);
    expect(pipe.transform(UUID)).toBe(UUID);
  });
});
