import {
  shouldExitOnParentDeath,
  startParentProcessGuard,
} from './parent-process-guard';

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

describe('startParentProcessGuard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a process that started under init alive', () => {
    const exit = vi.fn();

    startParentProcessGuard({ getParentPid: () => 1, exit, intervalMs: 2000 });
    vi.advanceTimersByTime(10_000);

    expect(exit).not.toHaveBeenCalled();
  });

  it('exits after a process with another parent is reparented to init', () => {
    let parentPid = 42;
    const exit = vi.fn();

    startParentProcessGuard({
      getParentPid: () => parentPid,
      exit,
      intervalMs: 2000,
    });
    vi.advanceTimersByTime(2000);
    expect(exit).not.toHaveBeenCalled();

    parentPid = 1;
    vi.advanceTimersByTime(2000);
    expect(exit).toHaveBeenCalledTimes(1);
  });
});
