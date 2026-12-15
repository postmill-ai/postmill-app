const PARENT_CHECK_INTERVAL_MS = 2000;

export const shouldExitOnParentDeath = (
  initialParentPid: number,
  currentParentPid: number
) => initialParentPid !== 1 && currentParentPid === 1;

/**
 * Watch for the process being reparented to init after it started under a
 * different parent. `nest start --watch` kills only its wrapper shell on
 * recompile, leaving the old server orphaned; without this it keeps the port
 * and serves stale code.
 *
 * The parent PID at startup is captured once. A process that legitimately
 * starts under init (for example a container without `--init`) must not be
 * mistaken for an orphan.
 */
export const startParentProcessGuard = ({
  getParentPid = () => process.ppid,
  exit = () => process.exit(0),
  intervalMs = PARENT_CHECK_INTERVAL_MS,
}: {
  getParentPid?: () => number;
  exit?: () => void;
  intervalMs?: number;
} = {}) => {
  const initialParentPid = getParentPid();
  const timer = setInterval(() => {
    if (shouldExitOnParentDeath(initialParentPid, getParentPid())) exit();
  }, intervalMs);
  timer.unref();
  return timer;
};
