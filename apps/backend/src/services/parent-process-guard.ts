export const shouldExitOnParentDeath = (
  initialParentPid: number,
  currentParentPid: number
) => initialParentPid !== 1 && currentParentPid === 1;
