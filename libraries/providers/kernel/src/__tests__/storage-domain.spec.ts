import { describe, it, expect } from 'vitest';
import { STORAGE_REQUIRED_METHODS } from '../domains/storage';

describe('storage domain contract', () => {
  it('declares the twelve required storage methods without duplicates', () => {
    expect(STORAGE_REQUIRED_METHODS).toHaveLength(12);
    expect(new Set(STORAGE_REQUIRED_METHODS).size).toBe(12);
  });
});
