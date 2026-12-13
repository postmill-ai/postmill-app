import { shouldExitOnParentDeath } from './parent-process-guard';

describe('shouldExitOnParentDeath', () => {
  it('does not exit when the process started under init', () => {
    expect(shouldExitOnParentDeath(1, 1)).toBe(false);
  });

  it('does not exit while the original parent is still present', () => {
    expect(shouldExitOnParentDeath(42, 42)).toBe(false);
  });

  it('exits when a process with another parent is reparented to init', () => {
    expect(shouldExitOnParentDeath(42, 1)).toBe(true);
  });
});
